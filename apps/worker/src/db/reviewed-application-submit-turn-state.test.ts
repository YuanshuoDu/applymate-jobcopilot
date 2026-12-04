import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import {
  hasNormallyCompletedApplicationSubmissionTurnWithClient,
  hasNormallyCompletedApplicationSubmissionTurnForReplayWithClient,
  readApplicationSubmissionTurnStopStateWithClient,
} from "./reviewed-application-submit-turn-state.js"

const derivedWaitProof = vi.hoisted(() => vi.fn())
vi.mock("./reviewed-application-submit-derived-wait.js", () => ({
  hasExactResolvedApplicationSubmitWaitWithClient: derivedWaitProof,
}))

const scope: ApplicationSubmissionStartScope = {
  userId: "owner", sessionId: "session", turnId: "turn", fillTurnId: "turn", applicationTaskId: "application",
  jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64), workerTaskId: "worker", executionId: "execution",
}
const completedTurn = {
  status: "completed", rootTaskId: "root", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null,
  leaseVersion: 3, revision: 9, completedAt: new Date("2026-01-02T03:04:05.000Z"),
}
const completedEvent = {
  id: "turn:turn:event:turn-completed",
  type: "turn.completed", actor: "orchestrator", taskId: "root", itemId: "final-item", correlationId: "final-step",
  idempotencyKey: "turn:turn:event:turn-completed",
  payload: { turnId: "turn", taskId: "root", finalItemId: "final-item",
    usage: { inputTokens: 10, outputTokens: 20, estimatedCostUsd: 0.01 } },
}
const completedItem = { id: "final-item", stepId: "final-step" }

type Options = {
  sessionStatus?: string
  missingSession?: boolean
  turn?: Record<string, unknown>
  turnRows?: readonly Record<string, unknown>[]
  events?: readonly Record<string, unknown>[]
  items?: readonly Record<string, unknown>[]
  interrupted?: boolean
}

function fixture(options: Options = {}) {
  const turn = { ...completedTurn, ...(options.turn ?? {}) }
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    const result = (rows: readonly unknown[]) => ({ rows, rowCount: rows.length })
    if (sql.startsWith('SELECT "status" FROM "agent_sessions"')) return result(options.missingSession ? [] : [{ status: options.sessionStatus ?? "completed" }])
    if (sql.startsWith('SELECT "status", "rootTaskId"')) return result(options.turnRows ?? [turn])
    if (sql.startsWith('SELECT "status" FROM "agent_turns"')) return result([{ status: options.turn?.status as string ?? "completed" }])
    if (sql.includes("'turn.completed', 'turn.failed', 'turn.interrupted'")) return result(options.events ?? [completedEvent])
    if (sql.includes('FROM "agent_events"') && sql.includes("turn.interrupted")) return result([{ stopped: options.interrupted ?? false }])
    if (sql.includes('FROM "agent_items"')) return result(options.items ?? [completedItem])
    throw new Error("Unexpected turn-state query")
  })
  return { client: { query } as unknown as PoolClient, query }
}

describe("reviewed submission terminal Turn proof", () => {
  it("accepts only the canonical completed Turn event with released lease and exact final item", async () => {
    const test = fixture()
    await expect(hasNormallyCompletedApplicationSubmissionTurnWithClient(test.client, scope)).resolves.toBe(true)
    const stillRunning = fixture({ sessionStatus: "running" })
    await expect(hasNormallyCompletedApplicationSubmissionTurnWithClient(stillRunning.client, scope)).resolves.toBe(true)
    expect(test.query.mock.calls.map(([sql]) => sql)).toEqual(expect.arrayContaining([
      expect.stringContaining('"leaseOwnerId"'), expect.stringContaining("turn.completed"), expect.stringContaining('FROM "agent_items"'),
    ]))
  })

  it.each([
    ["failed Session", { sessionStatus: "failed" }],
    ["aborted Session", { sessionStatus: "aborted" }],
    ["missing Session", { missingSession: true }],
    ["missing Turn", { turnRows: [] }],
    ["ambiguous Turn rows", { turnRows: [completedTurn, completedTurn] }],
    ["non-completed Turn", { turn: { status: "failed" } }],
    ["foreign root lineage", { turn: { rootTaskId: "other-root" } }],
    ["live lease owner", { turn: { leaseOwnerId: "worker" } }],
    ["live lease start", { turn: { leaseStartedAt: new Date() } }],
    ["live lease expiry", { turn: { leaseExpiresAt: new Date() } }],
    ["invalid lease generation", { turn: { leaseVersion: 0 } }],
    ["malformed lease generation", { turn: { leaseVersion: Number.NaN } }],
    ["missing completion timestamp", { turn: { completedAt: null } }],
    ["malformed completion timestamp", { turn: { completedAt: "not-a-date" } }],
    ["missing terminal event", { events: [] }],
    ["duplicate terminal events", { events: [completedEvent, completedEvent] }],
    ["failed terminal event", { events: [{ ...completedEvent, type: "turn.failed" }] }],
    ["interrupted Turn", { events: [completedEvent, { ...completedEvent, type: "turn.interrupted" }] }],
    ["pending interruption", { events: [completedEvent, { ...completedEvent, type: "turn.interrupt.requested" }] }],
    ["wrong event actor", { events: [{ ...completedEvent, actor: "system" }] }],
    ["wrong event identifier", { events: [{ ...completedEvent, id: "turn:other:event:turn-completed" }] }],
    ["wrong event root", { events: [{ ...completedEvent, taskId: "foreign-root" }] }],
    ["wrong final item", { events: [{ ...completedEvent, itemId: "other-item" }] }],
    ["missing final correlation", { events: [{ ...completedEvent, correlationId: "" }] }],
    ["wrong terminal key", { events: [{ ...completedEvent, idempotencyKey: "turn:other:event:turn-completed" }] }],
    ["extra payload field", { events: [{ ...completedEvent, payload: { ...completedEvent.payload, private: true } }] }],
    ["extra usage field", { events: [{ ...completedEvent, payload: { ...completedEvent.payload,
      usage: { ...completedEvent.payload.usage, private: true } } }] }],
    ["malformed usage", { events: [{ ...completedEvent, payload: { ...completedEvent.payload,
      usage: { ...completedEvent.payload.usage, inputTokens: -1 } } }] }],
    ["missing persisted final item", { items: [] }],
    ["final item uses a different step", { items: [{ ...completedItem, stepId: "other-step" }] }],
  ] satisfies Array<[string, Options]>)("rejects %s", async (_label, options) => {
    const test = fixture(options)
    await expect(hasNormallyCompletedApplicationSubmissionTurnWithClient(test.client, scope)).resolves.toBe(false)
  })

  it("admits waiting_for_user only when the private exact derived-wait proof succeeds", async () => {
    derivedWaitProof.mockClear()
    derivedWaitProof.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const accepted = fixture({ sessionStatus: "waiting_for_user" })
    await expect(hasNormallyCompletedApplicationSubmissionTurnWithClient(accepted.client, scope)).resolves.toBe(true)
    expect(derivedWaitProof).toHaveBeenCalledWith(accepted.client, scope, completedTurn.revision)

    const rejected = fixture({ sessionStatus: "waiting_for_user" })
    await expect(hasNormallyCompletedApplicationSubmissionTurnWithClient(rejected.client, scope)).resolves.toBe(false)
    expect(derivedWaitProof).toHaveBeenCalledTimes(2)
  })

  it("replays a normally completed Fill after its Session changes from running to waiting without authorizing a fresh action", async () => {
    derivedWaitProof.mockReset().mockResolvedValue(false)
    const running = fixture({ sessionStatus: "running" })
    expect(await hasNormallyCompletedApplicationSubmissionTurnWithClient(running.client, scope)).toBe(true)
    const waiting = fixture({ sessionStatus: "waiting_for_user" })
    expect(await hasNormallyCompletedApplicationSubmissionTurnWithClient(waiting.client, scope)).toBe(false)
    derivedWaitProof.mockClear()
    expect(await hasNormallyCompletedApplicationSubmissionTurnForReplayWithClient(waiting.client, scope)).toBe(true)
    expect(derivedWaitProof).not.toHaveBeenCalled()
    expect(waiting.query.mock.calls.every(([sql]) => sql.trimStart().startsWith("SELECT"))).toBe(true)
    expect(waiting.query.mock.calls[0]?.[1]).toEqual([scope.sessionId, scope.userId])
    expect(waiting.query.mock.calls[1]?.[1]).toEqual([scope.turnId, scope.sessionId, scope.userId])
  })

  it.each([
    ["foreign owner", { missingSession: true }],
    ["foreign Turn", { turnRows: [] }],
    ["foreign Root", { turn: { rootTaskId: "foreign-root" } }],
    ["interrupted", { events: [completedEvent, { ...completedEvent, type: "turn.interrupted" }] }],
    ["extra terminal", { events: [completedEvent, { ...completedEvent, type: "turn.failed" }] }],
    ["wrong final item", { items: [{ ...completedItem, stepId: "foreign-step" }] }],
    ["stopped Session", { sessionStatus: "aborted" }],
  ] satisfies Array<[string, Options]>)("rejects replay for %s", async (_name, options) => {
    const test = fixture({ sessionStatus: "waiting_for_user", ...options })
    expect(await hasNormallyCompletedApplicationSubmissionTurnForReplayWithClient(test.client, scope)).toBe(false)
  })

  it("rejects replay for a different Fill Turn without reading", async () => {
    const test = fixture({ sessionStatus: "waiting_for_user" })
    expect(await hasNormallyCompletedApplicationSubmissionTurnForReplayWithClient(test.client, { ...scope, fillTurnId: "other" })).toBe(false)
    expect(test.query).not.toHaveBeenCalled()
  })

  it("keeps the existing generic Stop snapshot limited to the old interruption signal", async () => {
    const test = fixture({ sessionStatus: "completed", turn: { status: "completed" }, interrupted: true })
    await expect(readApplicationSubmissionTurnStopStateWithClient(test.client, scope)).resolves.toEqual({
      sessionStatus: "completed", turnStatus: "completed", interrupted: true,
    })
    expect(test.query).toHaveBeenCalledTimes(3)
    expect(test.query.mock.calls.some(([sql]) => sql.includes("turn.interrupt.requested"))).toBe(false)
  })
})
