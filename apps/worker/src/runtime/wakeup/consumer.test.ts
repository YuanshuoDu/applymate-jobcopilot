import { beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"

const holdControl = vi.hoisted(() => ({ holdIds: [] as string[], errorIds: [] as string[] }))
const wakeDisposition = vi.hoisted(() => ({ protectedEventIds: [] as string[], defer: vi.fn() }))
const runTerminalOnlyWake = vi.hoisted(() => vi.fn())
vi.mock("./application-fill-terminal-only-wake.js", async importOriginal => ({
  ...await importOriginal<typeof import("./application-fill-terminal-only-wake.js")>(),
  runApplicationFillTerminalOnlyWake: runTerminalOnlyWake,
}))
vi.mock("./settled-fill-wake-transaction.js", async () => {
  const actual = await vi.importActual<typeof import("./settled-fill-wake-transaction.js")>("./settled-fill-wake-transaction.js")
  return {
    ...actual,
    runSettledFillWakeHold: vi.fn(async (
      client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
      row: { id: string; aggregateId: string }, userId: string,
    ) => {
      if (holdControl.errorIds.includes(row.id)) throw new Error("transient hold failure")
      if (!holdControl.holdIds.includes(row.id)) return "not_candidate" as const
      await client.query(`UPDATE "agent_outbox" AS wake SET "publishedAt"=CURRENT_TIMESTAMP,
        "attemptCount"=wake."attemptCount"+1,"lastError"=$4 WHERE wake."id"=$1 AND wake."topic"=$2
          AND wake."aggregateId"=$3 AND wake."publishedAt" IS NULL`,
      [row.id, "agent.turn.wakeup", row.aggregateId, "settled_fill_approval_held", userId])
      return "acknowledged" as const
    }),
  }
})
vi.mock("./reviewed-fill-wake-disposition.js", async () => {
  type PagePool = { connect(): Promise<{ query(sql: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>; release(): void }> }
  const cursors = new WeakMap<object, { createdAt: string; id: string }>()
  const deferred = async (_client: unknown, payload: AgentTurnWakeupPayload) => wakeDisposition.protectedEventIds.includes(payload.eventId)
    ? { status: "deferred" as const, sessionId: payload.sessionId, turnId: payload.turnId,
      itemId: payload.itemId, toolCallId: payload.toolCallId } : null
  return {
    deferProtectedReviewedSubmitWake: wakeDisposition.defer,
    observeProtectedReviewedSubmitWake: deferred,
    isExactReviewedSubmitWakeCandidate: (payload: AgentTurnWakeupPayload) => {
      const taskId = /^application-fill:([^:]+):/.exec(payload.waitId)?.[1]
      return payload.waitKind === "approval" && payload.status === "approved" && !!taskId
        && payload.waitId === `application-fill:${taskId}:${payload.turnId}`
        && payload.itemId === `agent-wait:approval:${payload.waitId}` && payload.toolCallId === `application-submit:${taskId}`
    },
    DEFAULT_WAKEUP_BATCH_SIZE: 10,
    DEFAULT_WAKEUP_POLL_MS: 1_000,
    createGenericWakeupPager(pool: PagePool, batchSize: number) {
      let pages = 0
      return {
        async next() {
          if (pages >= 16) return []
          const cursor = cursors.get(pool)
          const client = await pool.connect()
          try {
            await client.query("BEGIN")
            const result = await client.query(`SELECT "id","aggregateId","payload","createdAt"::text AS "createdAt"
              FROM "agent_outbox" WHERE "topic"=$1 AND "publishedAt" IS NULL
                AND ($2::timestamp IS NULL OR ("createdAt","id")>($2::timestamp,$3::text))
              ORDER BY "createdAt","id" LIMIT $4 FOR UPDATE SKIP LOCKED`,
            ["agent.turn.wakeup", cursor?.createdAt ?? null, cursor?.id ?? null, batchSize])
            await client.query("COMMIT")
            if (result.rows.length) pages += 1
            else cursors.delete(pool)
            return result.rows
          } catch (error) {
            await client.query("ROLLBACK")
            throw error
          } finally { client.release() }
        },
        advance(row: { id: string; createdAt?: Date | string }) {
          const createdAt = row.createdAt instanceof Date ? row.createdAt.toISOString().replace("T", " ").replace("Z", "") : row.createdAt
          if (typeof createdAt !== "string") throw new Error("test cursor unavailable")
          cursors.set(pool, { createdAt, id: row.id })
        },
      }
    },
  }
})

import { drainAgentWakeups, resumeAgentTurn, startAgentWakeupConsumer } from "./consumer.js"
import { prepareApplicationFillTerminalOnlyWake } from "./application-fill-terminal-only-wake.js"
import { reviewedFillDependencyWaitReceipt } from "../../queue/settled-approved-fill-dependency-park.js"
import { rootTaskStatusFromTurnResult } from "../subagents/root-task-status.js"
import { createSettledFillWakeupOptions } from "./settled-fill-hold.js"
import type { AgentTurnWakeupPayload } from "./types.js"

const wakeup: AgentTurnWakeupPayload = {
  eventId: "event_wakeup", sessionId: "session_1", turnId: "turn_1", itemId: "agent-wait:question:q1",
  waitKind: "question", waitId: "q1", toolCallId: "call_1", status: "answered", nextTurnRevision: 6,
}
const approvalWakeup: AgentTurnWakeupPayload = {
  eventId: "event_approval", sessionId: "session_1", turnId: "turn_1", itemId: "agent-wait:approval:a1",
  waitKind: "approval", waitId: "a1", toolCallId: "call_approval", status: "approved", nextTurnRevision: 6,
}

type FakeOutboxRow = { id: string; aggregateId: string; payload: unknown; createdAt?: Date | string; publishedAt?: Date | null }
type FakeDispatchRow = { id: string; aggregateId: string; idempotencyKey: string; payload: unknown; publishedAt: Date | null; attemptCount?: number; topic?: string }
type FakeOptions = {
  payload?: AgentTurnWakeupPayload
  rows?: FakeOutboxRow[]
  currentPayload?: unknown
  dispatchRows?: FakeDispatchRow[]
  sessionStatus?: string
  sessionSequenceRows?: Array<string | bigint | null>
  turn?: {
    userId: string; status: string; revision: number; source?: string; executionMode?: string | null; input?: unknown
    rootTaskId?: string | null; hasLiveLease?: boolean; leaseOwnerId?: string | null; leaseVersion?: number; leaseExpiresAt?: Date | string | null; leaseStartedAt?: string | null
  } | null
  item?: { status: string; taskId?: string | null; content: unknown } | null
  event?: { sessionId: string; turnId: string; itemId: string | null; type: string; payload: unknown } | null
  execution?: { userId: string; sessionId: string; status: string; error: string | null; completedAt: string | null } | null
  failEventOnce?: boolean
  failExecutionUpdateOnce?: boolean
  failDispatchAfterWriteOnce?: boolean
  beforeWakeAck?: (id: string) => Promise<void>
  turnUpdateRows?: number
  reviewedWait?: { status?: "approved" | "rejected"; rootLive?: boolean; rootSettled?: boolean; applicationTaskId?: string } | null
  readReviewedFillRows?: (sql: string, params?: unknown[]) => Record<string, unknown>[] | undefined
  queuedTurnId?: string
  sessionLockUnavailable?: boolean
}

function wakeupEnvelope(payload = wakeup) {
  return {
    eventId: payload.eventId, sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, type: "turn.wakeup",
    payload: {
      waitKind: payload.waitKind, waitId: payload.waitId, itemId: payload.itemId, turnId: payload.turnId,
      toolCallId: payload.toolCallId, status: payload.status, nextTurnRevision: payload.nextTurnRevision,
    },
  }
}

function settledSubmitEnvelope(turnId = "fill_turn") {
  const waitId = `application-fill:application_1:${turnId}`
  const itemId = `agent-wait:approval:${waitId}`
  return {
    eventId: "settled_submit_wakeup", sessionId: "session_1", turnId, itemId, type: "turn.wakeup",
    payload: { waitKind: "approval", waitId, itemId, turnId, toolCallId: "application-submit:application_1",
      status: "approved", nextTurnRevision: 9, answerAvailable: "[REDACTED]" },
  }
}

function fakePool(options: FakeOptions = {}) {
  const calls: Array<[string, unknown[] | undefined]> = []
  const currentWakeup = options.payload ?? wakeup
  const reviewedWait = options.reviewedWait ?? null
  const reviewedApprovalId = `reviewed-application-review:${currentWakeup.turnId}`
  const reviewedItemId = `agent-wait:approval:${reviewedApprovalId}`
  const reviewedToolCallId = `review_application:${currentWakeup.turnId}`
  const reviewedDecision = reviewedWait?.status ?? "approved"
  const applicationTaskId = reviewedWait?.applicationTaskId ?? "application-task-1"
  const reviewedScopeHash = `sha256:${"a".repeat(64)}`
  const reviewedExpiry = "2099-09-07T00:15:00.000Z"
  const reviewedPayload = { waitKind: "approval", waitId: reviewedApprovalId, itemId: reviewedItemId,
    turnId: currentWakeup.turnId, toolCallId: reviewedToolCallId, status: reviewedDecision,
    nextTurnRevision: currentWakeup.nextTurnRevision, answerAvailable: false }
  const reviewedApproval = reviewedWait ? {
    id: reviewedApprovalId, userId: "user_1", sessionId: currentWakeup.sessionId, turnId: currentWakeup.turnId,
    taskId: applicationTaskId, jobId: "job-1", type: "review_application", status: reviewedDecision,
    title: "Review selected application",
    body: "Approve these reviewed materials for a later form fill. This approval does not authorize submission.",
    payload: { applicationTaskId, jobId: "job-1" }, toolCallId: reviewedToolCallId, scopeHash: reviewedScopeHash,
    revision: currentWakeup.nextTurnRevision - 2, expiresAt: new Date(reviewedExpiry),
    decidedAt: new Date(reviewedExpiry), consumedAt: null,
  } : null
  const reviewedResolutionEvent = reviewedWait ? {
    id: "event-approved", sessionId: currentWakeup.sessionId, turnId: currentWakeup.turnId, itemId: reviewedItemId,
    taskId: applicationTaskId, type: "approval.resolved", actor: "user", correlationId: reviewedApprovalId,
    causationId: reviewedItemId, payload: reviewedPayload,
  } : null
  const reviewedWakeupEvent = reviewedWait ? {
    id: currentWakeup.eventId, sessionId: currentWakeup.sessionId, turnId: currentWakeup.turnId, itemId: reviewedItemId,
    taskId: null, type: "turn.wakeup", actor: "user", correlationId: currentWakeup.turnId,
    causationId: "event-approved", payload: reviewedPayload,
  } : null
  const rows = new Map((options.rows ?? [{ id: "outbox_1", aggregateId: currentWakeup.sessionId, payload: wakeupEnvelope(currentWakeup) }])
    .map((row, index) => [row.id, { ...row, createdAt: row.createdAt ?? new Date(Date.UTC(2026, 0, index + 1)), publishedAt: row.publishedAt ?? null }]))
  const outboxUpdates: Array<{ id: string; lastError: unknown }> = []
  let turn = options.turn === undefined ? {
    userId: "user_1", status: currentWakeup.waitKind === "approval" ? "waiting_for_approval" : "waiting_for_user",
    revision: currentWakeup.nextTurnRevision, source: "user", executionMode: "canonical_task_graph", input: {}, rootTaskId: null, hasLiveLease: false,
  } : options.turn
  const item = options.item === undefined
    ? reviewedWait
      ? { status: "completed", taskId: null, stepId: null, revision: 1, content: {
        waitKind: "approval", approvalId: reviewedApprovalId, toolCallId: reviewedToolCallId, action: "review_application",
        title: "Review selected application",
        body: "Approve these reviewed materials for a later form fill. This approval does not authorize submission.",
        impact: { externalSubmission: false, jobId: "job-1" }, scopeHash: reviewedScopeHash,
        receiptRevision: currentWakeup.nextTurnRevision - 2, expiresAt: reviewedExpiry, decision: reviewedDecision,
        responseAvailable: true, respondedAt: reviewedExpiry,
      } }
      : currentWakeup.waitKind === "approval"
      ? { status: "completed", taskId: null, content: { waitKind: "approval", approvalId: "a1", toolCallId: "call_approval" } }
      : { status: "completed", taskId: null, content: { waitKind: "question", questionId: "q1", toolCallId: "call_1", answer: "secret-answer" } }
    : options.item
  const event = options.event === undefined ? { sessionId: currentWakeup.sessionId, turnId: currentWakeup.turnId, itemId: currentWakeup.itemId, type: "turn.wakeup", payload: wakeupEnvelope(currentWakeup).payload } : options.event
  const execution = options.execution === undefined ? { userId: "user_1", sessionId: wakeup.sessionId, status: "waiting_for_user", error: "old error", completedAt: "old completion" } : options.execution
  let failEventOnce = options.failEventOnce ?? false
  let failExecutionUpdateOnce = options.failExecutionUpdateOnce ?? false
  let failDispatchAfterWriteOnce = options.failDispatchAfterWriteOnce ?? false
  let dispatchRows = (options.dispatchRows ?? []).map(row => ({ ...row }))
  let sessionSequenceCall = 0
  let transactionSnapshot: { turn: typeof turn; execution: typeof execution; dispatchRows: FakeDispatchRow[] } | null = null
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      const reviewedRows = options.readReviewedFillRows?.(sql, params)
      if (reviewedRows) return { rows: reviewedRows, rowCount: reviewedRows.length }
      if (sql === "BEGIN") {
        transactionSnapshot = { turn: turn ? { ...turn } : turn, execution: execution ? { ...execution } : execution, dispatchRows: dispatchRows.map(row => ({ ...row })) }
        return { rows: [], rowCount: 0 }
      }
      if (sql === "COMMIT") {
        transactionSnapshot = null
        return { command: "COMMIT", rows: [], rowCount: 0 }
      }
      if (sql === "ROLLBACK") {
        if (transactionSnapshot) {
          turn = transactionSnapshot.turn ? { ...transactionSnapshot.turn } : transactionSnapshot.turn
          if (execution && transactionSnapshot.execution) Object.assign(execution, transactionSnapshot.execution)
          dispatchRows = transactionSnapshot.dispatchRows.map(row => ({ ...row }))
        }
        transactionSnapshot = null
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('FROM "agent_outbox" AS wake') && sql.includes('JOIN "agent_sessions" AS session')) {
        const pending = [...rows.values()].filter(row => row.publishedAt === null)
          .map(row => ({ ...row, nominatedOwnerUserId: "user_1" }))
        return { rows: pending, rowCount: pending.length }
      }
      if (sql.includes('FROM "agent_outbox" AS wake') && sql.includes("FOR UPDATE OF wake")) {
        const row = rows.get(String(params?.[0]))
        const scoped = row && row.aggregateId === params?.[2] && params?.[3] === "user_1"
        return { rows: scoped ? [{ ...row, payload: options.currentPayload ?? row.payload }] : [], rowCount: scoped ? 1 : 0 }
      }
      if (sql.includes('FROM "agent_outbox"') && sql.includes('"createdAt"::text AS "createdAt"') && sql.includes("FOR UPDATE SKIP LOCKED")) {
        const cursorTime = params?.[1] ? Date.parse(String(params[1])) : -Infinity
        const cursorId = String(params?.[2] ?? "")
        const time = (row: FakeOutboxRow) => row.createdAt instanceof Date ? row.createdAt.getTime() : Date.parse(String(row.createdAt))
        const pending = [...rows.values()].filter(row => row.publishedAt === null)
          .filter(row => time(row) > cursorTime || (time(row) === cursorTime && row.id > cursorId))
          .sort((left, right) => time(left) - time(right) || left.id.localeCompare(right.id))
          .slice(0, Number(params?.[3]))
          .map(row => ({ ...row, createdAt: new Date(time(row)).toISOString().replace("T", " ").replace("Z", "") }))
        return { rows: pending, rowCount: pending.length }
      }
      if (sql.includes('SELECT "id", "aggregateId", "payload", "publishedAt"')) {
        const row = rows.get(String(params?.[0]))
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
      }
      if (sql.includes('SELECT "userId", "status" FROM "agent_sessions"')) {
        if (sql.includes("NOWAIT") && options.sessionLockUnavailable) throw Object.assign(new Error("lock unavailable"), { code: "55P03" })
        return { rows: [{ userId: "user_1", status: options.sessionStatus ?? "running" }], rowCount: 1 }
      }
      if (sql.includes('FROM "agent_events"')) {
        if (sql.includes("type\" = 'approval.resolved'")) return { rows: reviewedResolutionEvent ? [reviewedResolutionEvent] : [], rowCount: reviewedResolutionEvent ? 1 : 0 }
        if (sql.includes("type\" = 'turn.wakeup'") && sql.includes("LIMIT 2")) return { rows: reviewedWakeupEvent ? [reviewedWakeupEvent] : [], rowCount: reviewedWakeupEvent ? 1 : 0 }
        if (failEventOnce) {
          failEventOnce = false
          throw new Error("temporary database failure")
        }
        if (sql.includes("type\" = 'turn.wakeup'") && !sql.includes("LIMIT 2")) {
          if (options.event !== undefined) return { rows: event ? [event] : [], rowCount: event ? 1 : 0 }
          const row = [...rows.values()].find(candidate => (candidate.payload as { eventId?: string }).eventId === params?.[0])
          const envelope = row?.payload as { turnId?: string; itemId?: string; type?: string; payload?: unknown } | undefined
          const wakeEvent = row && envelope ? { sessionId: row.aggregateId, turnId: envelope.turnId, itemId: envelope.itemId,
            type: envelope.type, payload: envelope.payload } : null
          return { rows: wakeEvent ? [wakeEvent] : [], rowCount: wakeEvent ? 1 : 0 }
        }
        return { rows: event ? [event] : [], rowCount: event ? 1 : 0 }
      }
      if (sql.includes('SELECT "aggregateId", "topic" FROM "agent_outbox"')) {
        const row = dispatchRows.find(candidate => candidate.idempotencyKey === String(params?.[0]))
        return row ? { rows: [{ aggregateId: row.aggregateId, topic: row.topic ?? "agent.turn.dispatch" }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sql.includes('active_app."fillTurnId"=turn."id"')) return { rows: [], rowCount: 0 }
      if (sql.includes('SELECT turn."id"') && sql.includes('FROM "agent_turns"')) return { rows: turn ? [{ id: currentWakeup.turnId }] : [], rowCount: turn ? 1 : 0 }
      if (sql.includes('SELECT turn."userId"')) {
        const selected = params?.[0] === options.queuedTurnId
          ? { userId: "user_1", status: "queued", revision: 1, source: "user", executionMode: null, input: {}, rootTaskId: null, hasLiveLease: false }
          : turn
        return { rows: selected ? [selected] : [], rowCount: selected ? 1 : 0 }
      }
      if (sql.includes('SELECT set_config')) return { rows: [], rowCount: 1 }
      if (sql.includes('FROM "agent_approvals"')) return { rows: reviewedApproval ? [reviewedApproval] : [], rowCount: reviewedApproval ? 1 : 0 }
      if (sql.includes('FROM "agent_items"')) return { rows: item ? [item] : [], rowCount: item ? 1 : 0 }
      if (sql.includes('FROM "sub_agent_tasks" root')) return reviewedWait?.rootLive === false
        ? { rows: [], rowCount: 0 }
        : { rows: [{ id: turn?.rootTaskId, status: reviewedWait?.rootSettled ? "waiting_for_user" : "running",
          leaseOwner: reviewedWait?.rootSettled ? null : turn?.leaseOwnerId }], rowCount: 1 }
      if (sql.includes('UPDATE "agent_sessions"')) {
        const configured = options.sessionSequenceRows?.[sessionSequenceCall++]
        const eventSequence = configured === undefined ? "10" : configured
        return eventSequence === null ? { rows: [], rowCount: 0 } : { rows: [{ eventSequence }], rowCount: 1 }
      }
      if (sql.includes('UPDATE "agent_executions"')) {
        if (failExecutionUpdateOnce) {
          failExecutionUpdateOnce = false
          throw new Error("execution update failed")
        }
        const currentExecution = execution
        const matches = currentExecution !== null && currentExecution.userId === params?.[0] && currentExecution.sessionId === params?.[1] && currentExecution.status === "waiting_for_user"
        if (matches) {
          currentExecution.status = "queued"
          currentExecution.error = null
          currentExecution.completedAt = null
        }
        return { rows: [], rowCount: matches ? 1 : 0 }
      }
      if (sql.includes('UPDATE "agent_turns"')) {
        const rowCount = options.turnUpdateRows ?? 1
        if (rowCount === 1 && sql.includes("SET \"status\" = 'queued'")) turn = turn ? { ...turn, status: "queued", revision: turn.revision + 1, hasLiveLease: false, leaseOwnerId: null, leaseExpiresAt: null, leaseStartedAt: null } : turn
        return { rows: [], rowCount }
      }
      if (sql.includes('INSERT INTO "agent_outbox"') && params?.[1] === "agent.turn.dispatch") {
        const idempotencyKey = String(params?.[3])
        const existing = dispatchRows.find(row => row.idempotencyKey === idempotencyKey)
        const nextPayload = JSON.parse(String(params?.[4]))
        const sameScope = existing?.aggregateId === String(params?.[2]) && (existing.topic ?? "agent.turn.dispatch") === "agent.turn.dispatch"
        if (existing && sql.includes('DO UPDATE') && sameScope) {
          existing.payload = nextPayload
          existing.publishedAt = null
          existing.attemptCount = (existing.attemptCount ?? 0) + 1
        } else if (!existing) dispatchRows.push({ id: String(params?.[0]), aggregateId: String(params?.[2]), idempotencyKey, payload: nextPayload, publishedAt: null })
        if (failDispatchAfterWriteOnce) {
          failDispatchAfterWriteOnce = false
          throw new Error("dispatch write failed")
        }
        return { rows: [], rowCount: existing ? 0 : 1 }
      }
      if (sql.includes('UPDATE "agent_outbox"')) {
        const id = String(params?.[0])
        await options.beforeWakeAck?.(id)
        const row = rows.get(id)
        if (row && sql.includes('SET "publishedAt"')) row.publishedAt = new Date(0)
        outboxUpdates.push({ id, lastError: sql.includes("AS wake") ? params?.[3] : params?.[2] })
        return { rows: [], rowCount: row ? 1 : 0 }
      }
      return { rows: [], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool
  return {
    pool, client, calls, outboxUpdates, rows, dispatchRows: () => dispatchRows, execution,
    get turn() { return turn }, setLiveLease(hasLiveLease: boolean) { if (turn) turn = { ...turn, hasLiveLease } },
    setSessionLockUnavailable(unavailable: boolean) { options.sessionLockUnavailable = unavailable },
  }
}

function hasCall(calls: Array<[string, unknown[] | undefined]>, fragment: string): boolean {
  return calls.some(([sql]) => sql.includes(fragment))
}

function hasWrite(calls: Array<[string, unknown[] | undefined]>): boolean {
  return calls.some(([sql]) => sql.includes('UPDATE "agent_turns"') || sql.includes('UPDATE "agent_sessions"') || sql.includes('INSERT INTO'))
}

describe("Agent wakeup consumer", () => {
  beforeEach(() => {
    holdControl.holdIds = []
    holdControl.errorIds = []
    wakeDisposition.protectedEventIds = []
    wakeDisposition.defer.mockReset().mockImplementation(async (_client, payload: AgentTurnWakeupPayload) =>
      wakeDisposition.protectedEventIds.includes(payload.eventId) ? {
        status: "deferred", sessionId: payload.sessionId, turnId: payload.turnId,
        itemId: payload.itemId, toolCallId: payload.toolCallId,
      } : null)
  })

  it.each([
    { lane: "ordinary approval", active: true, authorized: true, consumed: false, outcome: "resumed", fence: undefined },
    { lane: "settled dependency with exact current approval", active: false, authorized: true, consumed: true, outcome: "resumed", fence: undefined },
    { lane: "settled dependency with pending Stop", active: false, authorized: true, consumed: true, outcome: "deferred", fence: "Stop" },
    { lane: "settled dependency with active Pause", active: false, authorized: true, consumed: true, outcome: "deferred", fence: "active Pause" },
    { lane: "unproven dependency", active: false, authorized: true, consumed: false, outcome: "blocked", fence: undefined },
    { lane: "dependency before submit intent", active: false, authorized: false, consumed: true, outcome: "blocked", fence: undefined },
  ])("separates the same approved submit wake at the original Root for $lane", async ({ active, authorized, consumed, outcome, fence }) => {
    const { deferProtectedReviewedSubmitWake } = await vi.importActual<typeof import("./reviewed-fill-wake-disposition.js")>(
      "./reviewed-fill-wake-disposition.js",
    )
    wakeDisposition.defer.mockImplementation(deferProtectedReviewedSubmitWake)
    const { eventId, sessionId, turnId, itemId, payload: wake } = settledSubmitEnvelope()
    const payload: AgentTurnWakeupPayload = { eventId, sessionId, turnId, itemId, waitKind: "approval",
      waitId: wake.waitId, toolCallId: wake.toolCallId, status: "approved", nextTurnRevision: wake.nextTurnRevision }
    const identity = { userId: "user_1", sessionId, fillTurnId: turnId, rootTaskId: "root_1",
      applicationTaskId: "application_1", jobId: "job_1", approvalId: wake.waitId }
    const waitId = "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a", stepCount = 2, toolCallCount = 2
    const engineResult = { status: active ? "waiting_for_approval" as const : "waiting_for_dependency" as const,
      waitId: active ? wake.waitId : waitId, stepCount, toolCallCount }
    const dependency = { waitId, stepCount, toolCallCount, fillerTaskId: "filler", fillerAttemptCount: 1,
      waitStepId: "wait-step", waitToolCallId: "wait-call" }
    const stamp = new Date("2026-12-01T10:00:00Z")
    const receipt = reviewedFillDependencyWaitReceipt(identity, dependency, stamp)
    const cleared = { leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, closedAt: null,
      nextAttemptAt: null, failureReason: null }
    const turn = { userId: identity.userId, status: "waiting_for_approval", revision: wake.nextTurnRevision,
      rootTaskId: identity.rootTaskId, source: "user", executionMode: "canonical_task_graph", hasLiveLease: false }
    const fake = fakePool({ payload, turn, item: { status: "completed", content: {
      waitKind: "approval", approvalId: wake.waitId, toolCallId: wake.toolCallId,
    } }, readReviewedFillRows(sql, params) {
      if (sql.includes('AS "allowed"')) {
        expect(params).toEqual([sessionId, turnId, identity.userId, `agent-task-graph-stop:${sessionId}:${turnId}`])
        if (fence === "Stop") {
          expect(sql).toContain("turn.interrupted")
          expect(sql).toContain("turn.interrupt.requested")
          expect(sql).toContain("agent_outbox")
        }
        if (fence === "active Pause") {
          expect(sql).toContain("session.pause_requested")
          expect(sql).toContain("session.resume_requested")
          expect(sql).toContain('resumed."sequence">pause."sequence"')
        }
        return [{ allowed: !fence }]
      }
      if (sql.includes('FROM "sub_agent_tasks" AS root')) {
        expect(params).toEqual([identity.rootTaskId, sessionId, turnId, identity.userId])
        return [{ ...cleared, id: identity.rootTaskId, sessionId, turnId, rootTaskId: identity.rootTaskId, parentTaskId: null,
          role: "orchestrator", taskType: "root", attemptCount: 1, depth: 0, completedAt: null,
          turnSource: "user", turnExecutionMode: "canonical_task_graph", turnStatus: turn.status, turnRevision: turn.revision,
          turnLeaseOwnerId: null, turnLeaseStartedAt: null, turnLeaseExpiresAt: null,
          status: rootTaskStatusFromTurnResult(engineResult), result: { ...engineResult, finalItemId: null } }]
      }
      if (sql.includes('SELECT "id","userId","jobId","sessionId","fillTurnId","fillTurnSessionId","fillTurnUserId"')
        && sql.includes('FROM "application_tasks"')) {
        expect(params).toEqual([identity.applicationTaskId, identity.userId, sessionId, turnId])
        return [{ id: identity.applicationTaskId, userId: identity.userId, sessionId, jobId: identity.jobId, fillTurnId: turnId,
          fillTurnSessionId: sessionId, fillTurnUserId: identity.userId,
          status: authorized ? "filling" : "waiting_for_authorization", checkpoint: authorized ? "submission_authorized" : "form_filled",
          workerTaskId: authorized ? "submission_1" : null }]
      }
      if (sql.includes('SELECT "id","type","actor","body","data","createdAt" FROM "application_task_events"')) {
        expect(params).toEqual([identity.applicationTaskId, receipt.type, receipt.id, turnId, waitId])
        return [{ ...receipt, createdAt: stamp }]
      }
      if (sql.includes('FROM "agent_wait_conditions"')) {
        expect(params).toEqual([identity.userId, sessionId, waitId])
        return [{ id: waitId, userId: identity.userId, sessionId, consumedAt: consumed ? stamp : null }]
      }
      if (sql.includes('FROM "sub_agent_tasks" AS filler')) {
        expect(params).toEqual([identity.userId, sessionId, turnId, identity.rootTaskId, dependency.waitStepId, dependency.waitToolCallId])
        return [{ ...cleared, id: dependency.fillerTaskId, attemptCount: dependency.fillerAttemptCount,
          status: "completed", taskType: "application_fill_for_review", completedAt: stamp }]
      }
    } })
    const resumed = outcome === "resumed"
    const processed = await drainAgentWakeups(fake.pool, 1)
    expect(fake.outboxUpdates).toEqual(outcome === "deferred" ? [] : [
      { id: "outbox_1", lastError: resumed ? null : "wait_scope_mismatch" },
    ])
    expect(processed).toBe(outcome === "deferred" ? 0 : 1)
    expect(fake.turn).toMatchObject({ status: resumed ? "queued" : "waiting_for_approval" })
    expect(fake.dispatchRows()).toHaveLength(Number(resumed))
    expect(hasWrite(fake.calls)).toBe(resumed)
    if (outcome === "deferred") {
      expect(fake.rows.get("outbox_1")?.publishedAt).toBeNull()
      const sessionLock = fake.calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions"')
        && sql.includes('WHERE "id" = $1 FOR UPDATE'))
      const turnLock = fake.calls.findIndex(([sql]) => sql.includes('FROM "agent_turns" AS turn')
        && sql.includes("FOR UPDATE"))
      const stopPauseFence = fake.calls.findIndex(([sql]) => sql.includes('AS "allowed"'))
      expect(sessionLock).toBeGreaterThanOrEqual(0)
      expect(turnLock).toBeGreaterThan(sessionLock)
      expect(stopPauseFence).toBeGreaterThan(turnLock)
    }
  })

  it("defers an exact parked submit without writing and paginates to an ordinary later wake", async () => {
    const approvalId = "application-fill:application_1:fill_turn"
    const parked: AgentTurnWakeupPayload = { eventId: "parked_submit", sessionId: "session_1", turnId: "fill_turn",
      itemId: `agent-wait:approval:${approvalId}`, waitKind: "approval", waitId: approvalId,
      toolCallId: "application-submit:application_1", status: "approved", nextTurnRevision: 9 }
    const later: AgentTurnWakeupPayload = { ...wakeup, eventId: "already_queued", turnId: "queued_turn",
      itemId: "agent-wait:question:q2", waitId: "q2", toolCallId: "call_2" }
    const fake = fakePool({ payload: parked, rows: [
      { id: "parked_outbox", aggregateId: "session_1", payload: wakeupEnvelope(parked), createdAt: new Date("2026-12-01T10:00:00Z") },
      { id: "later_outbox", aggregateId: "session_1", payload: wakeupEnvelope(later), createdAt: new Date("2026-12-01T10:00:01Z") },
    ], queuedTurnId: "queued_turn", turn: { userId: "user_1", status: "waiting_for_approval", revision: 9,
      rootTaskId: "root_1", hasLiveLease: false }, item: { status: "completed", taskId: null, content: {
        waitKind: "approval", approvalId, toolCallId: parked.toolCallId,
      } } })
    wakeDisposition.protectedEventIds = [parked.eventId]

    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(1)
    expect(fake.rows.get("parked_outbox")?.publishedAt).toBeNull()
    expect(fake.outboxUpdates).toEqual([{ id: "later_outbox", lastError: null }])
    expect(fake.dispatchRows()).toHaveLength(0)
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
    expect(wakeDisposition.defer).toHaveBeenCalledOnce()
  })

  it("defers a reviewed wake on Session lock contention and resumes it after the lock clears", async () => {
    const approvalId = "application-fill:application_1:fill_turn"
    const reviewed: AgentTurnWakeupPayload = { eventId: "reviewed_contention", sessionId: "session_1", turnId: "fill_turn",
      itemId: `agent-wait:approval:${approvalId}`, waitKind: "approval", waitId: approvalId,
      toolCallId: "application-submit:application_1", status: "approved", nextTurnRevision: 9 }
    const fake = fakePool({ payload: reviewed,
      rows: [{ id: "reviewed_outbox", aggregateId: reviewed.sessionId, payload: wakeupEnvelope(reviewed) }],
      item: { status: "completed", taskId: null, content: { waitKind: "approval", approvalId, toolCallId: reviewed.toolCallId } },
      sessionLockUnavailable: true })

    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(0)
    expect(fake.rows.get("reviewed_outbox")?.publishedAt).toBeNull()
    expect(fake.outboxUpdates).toEqual([])
    expect(fake.dispatchRows()).toHaveLength(0)
    expect(fake.calls.some(([sql]) => sql.includes("FOR UPDATE NOWAIT"))).toBe(true)
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)

    fake.setSessionLockUnavailable(false)
    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(0)
    expect(fake.rows.get("reviewed_outbox")?.publishedAt).toBeNull()
    expect(fake.outboxUpdates).toEqual([])
    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(1)
    expect(fake.rows.get("reviewed_outbox")?.publishedAt).not.toBeNull()
    expect(fake.outboxUpdates).toEqual([{ id: "reviewed_outbox", lastError: null }])
    expect(fake.dispatchRows()).toHaveLength(1)
  })

  it.each(["queued", "in_progress"] as const)("keeps an exact parked duplicate %s wake pending", async status => {
    const approvalId = "application-fill:application_1:fill_turn"
    const parked: AgentTurnWakeupPayload = { eventId: `parked_${status}`, sessionId: "session_1", turnId: "fill_turn",
      itemId: `agent-wait:approval:${approvalId}`, waitKind: "approval", waitId: approvalId,
      toolCallId: "application-submit:application_1", status: "approved", nextTurnRevision: 9 }
    const fake = fakePool({ payload: parked, turn: { userId: "user_1", status, revision: 10,
      rootTaskId: "root_1", hasLiveLease: false } })
    wakeDisposition.protectedEventIds = [parked.eventId]

    await expect(resumeAgentTurn(fake.pool, parked)).resolves.toMatchObject({ status: "deferred" })
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"') || sql.includes("INSERT INTO"))).toBe(false)
    expect(wakeDisposition.defer).not.toHaveBeenCalled()
  })

  it("resumes the same Turn and preserves the original toolCallId", async () => {
    const fake = fakePool()
    const result = await resumeAgentTurn(fake.pool, wakeup)

    expect(result).toMatchObject({ status: "resumed", turnId: "turn_1", itemId: wakeup.itemId, toolCallId: "call_1" })
    const resumeEvent = fake.calls.find(([sql]) => sql.includes("'turn.resumed'"))
    expect(resumeEvent).toBeDefined()
    expect(JSON.stringify(fake.calls)).not.toContain("secret-answer")
    expect(fake.calls.some(([sql, params]) => sql.includes('UPDATE "agent_turns" AS turn') && sql.includes('SET "status" = \'queued\'') && params?.includes(6))).toBe(true)
    expect(fake.calls.some(([sql]) => sql.includes('session."userId" = turn."userId"'))).toBe(true)
    expect(fake.execution).toEqual({ userId: "user_1", sessionId: wakeup.sessionId, status: "queued", error: null, completedAt: null })
    expect(fake.dispatchRows()).toHaveLength(1)
    const dispatch = fake.dispatchRows()[0]
    expect(dispatch.aggregateId).toBe(wakeup.sessionId)
    expect(dispatch.idempotencyKey).toBe("turn-dispatch:turn_1")
    expect(Object.keys(dispatch.payload as object).sort()).toEqual(["ownerId", "sessionId", "turnId"])
    expect(dispatch.payload).toEqual({ turnId: wakeup.turnId, sessionId: wakeup.sessionId, ownerId: "wakeup:event_wakeup" })
  })

  it("accepts an explicit durable waitId on a question item", async () => {
    const fake = fakePool({ item: {
      status: "completed",
      content: { waitKind: "question", waitId: "q1", toolCallId: "call_1" },
    } })

    await expect(resumeAgentTurn(fake.pool, wakeup)).resolves.toMatchObject({ status: "resumed" })
    expect(fake.calls.some(([sql]) => sql.includes("SET \"status\" = 'queued'"))).toBe(true)
  })

  it("resumes an approval wait and clears stale lease ownership before queueing", async () => {
    const fake = fakePool({
      payload: approvalWakeup,
      turn: {
        userId: "user_1", status: "waiting_for_approval", revision: approvalWakeup.nextTurnRevision,
        leaseOwnerId: "stale-owner", leaseExpiresAt: "2026-09-01T00:01:00.000Z", leaseStartedAt: "2026-09-01T00:00:00.000Z",
      },
    })

    await expect(resumeAgentTurn(fake.pool, approvalWakeup)).resolves.toMatchObject({ status: "resumed", turnId: approvalWakeup.turnId, itemId: approvalWakeup.itemId })
    expect(fake.turn).toMatchObject({ status: "queued", leaseOwnerId: null, leaseExpiresAt: null, leaseStartedAt: null })
    const turnUpdate = fake.calls.find(([sql]) => sql.includes('UPDATE "agent_turns" AS turn'))?.[0] ?? ""
    expect(turnUpdate).toContain('"leaseOwnerId" = NULL')
    expect(turnUpdate).toContain('"leaseExpiresAt" = NULL')
    expect(turnUpdate).toContain('"leaseStartedAt" = NULL')
    expect(fake.dispatchRows()[0]?.payload).toEqual({ turnId: approvalWakeup.turnId, sessionId: approvalWakeup.sessionId, ownerId: "wakeup:event_approval" })
  })

  it("resets a prior dispatch once for a new wakeup and not on repeated delivery", async () => {
    const publishedAt = new Date("2026-09-22T10:00:00.000Z")
    const fake = fakePool({ dispatchRows: [{ id: "dispatch_1", aggregateId: wakeup.sessionId, idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: wakeup.turnId, sessionId: wakeup.sessionId, ownerId: "old-server-owner" }, publishedAt }] })

    await expect(resumeAgentTurn(fake.pool, wakeup)).resolves.toMatchObject({ status: "resumed" })
    expect(fake.dispatchRows()[0]?.publishedAt).toBeNull()
    expect(fake.dispatchRows()[0]?.payload).toEqual({ turnId: wakeup.turnId, sessionId: wakeup.sessionId, ownerId: "wakeup:event_wakeup" })
    await expect(resumeAgentTurn(fake.pool, wakeup)).resolves.toMatchObject({ status: "already_resumed" })

    expect(fake.dispatchRows()).toHaveLength(1)
    expect(fake.calls.filter(([sql, params]) => sql.includes('INSERT INTO "agent_outbox"') && params?.[1] === "agent.turn.dispatch")).toHaveLength(1)
  })

  it("fails closed when a foreign dispatch row reuses the Turn idempotency key", async () => {
    const fake = fakePool({ dispatchRows: [{ id: "foreign_dispatch", aggregateId: "other_session", idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: wakeup.turnId, sessionId: "other_session", ownerId: "foreign" }, publishedAt: null }] })

    await expect(resumeAgentTurn(fake.pool, wakeup)).rejects.toMatchObject({ code: "outbox_scope_mismatch" })
    expect(fake.turn).toMatchObject({ status: "waiting_for_user", revision: wakeup.nextTurnRevision })
    expect(fake.dispatchRows()).toHaveLength(1)
  })

  it("fails closed and leaves a foreign-topic dispatch row unchanged", async () => {
    const foreign = { id: "foreign_topic", aggregateId: wakeup.sessionId, idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: "foreign_turn", sessionId: wakeup.sessionId, ownerId: "foreign" }, publishedAt: new Date("2026-09-22T10:00:00.000Z"), attemptCount: 4, topic: "agent.other.topic" }
    const fake = fakePool({ dispatchRows: [foreign] })

    await expect(resumeAgentTurn(fake.pool, wakeup)).rejects.toMatchObject({ code: "outbox_scope_mismatch" })
    expect(fake.turn).toMatchObject({ status: "waiting_for_user", revision: wakeup.nextTurnRevision })
    expect(fake.dispatchRows()).toEqual([foreign])
  })

  it("rolls back a dispatch reset when its transaction fails", async () => {
    const publishedAt = new Date("2026-09-22T10:00:00.000Z")
    const fake = fakePool({
      dispatchRows: [{ id: "dispatch_1", aggregateId: wakeup.sessionId, idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: wakeup.turnId, sessionId: wakeup.sessionId, ownerId: "old-server-owner" }, publishedAt }],
      failDispatchAfterWriteOnce: true,
    })

    await expect(resumeAgentTurn(fake.pool, wakeup)).rejects.toThrow("dispatch write failed")
    expect(fake.turn).toMatchObject({ status: "waiting_for_user", revision: wakeup.nextTurnRevision })
    expect(fake.dispatchRows()[0]?.publishedAt).toBe(publishedAt)
    expect(fake.dispatchRows()[0]?.payload).toEqual({ turnId: wakeup.turnId, sessionId: wakeup.sessionId, ownerId: "old-server-owner" })
  })

  it("claims and marks durable wakeups after the same-lineage resume", async () => {
    const fake = fakePool()
    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(1)
    expect(fake.outboxUpdates).toEqual([{ id: "outbox_1", lastError: null }])
    const pendingSelect = fake.calls.find(([sql]) => sql.includes('FROM "agent_outbox"') && sql.includes('"publishedAt" IS NULL'))
    expect(pendingSelect?.[0]).toContain('LIMIT $4 FOR UPDATE SKIP LOCKED')
    expect(pendingSelect?.[0]).not.toContain('FOR UPDATE SKIP LOCKED LIMIT')
    expect(fake.calls.some(([sql]) => sql === "COMMIT")).toBe(true)
  })

  it("defers an exact scheduled continuation answer until its live root lease is released", async () => {
    const fake = fakePool({
      rows: [
        { id: "scheduled_answer_1", aggregateId: wakeup.sessionId, payload: wakeupEnvelope() },
        { id: "scheduled_answer_2", aggregateId: wakeup.sessionId, payload: wakeupEnvelope() },
      ],
      turn: {
        userId: "user_1", status: "waiting_for_user", revision: wakeup.nextTurnRevision,
        source: "automation", executionMode: "canonical_task_graph", input: { automationRunMode: "scheduled" },
        rootTaskId: "root_1", hasLiveLease: true,
      },
      item: {
        status: "completed", taskId: null,
        content: { waitKind: "question", questionId: wakeup.waitId, toolCallId: wakeup.toolCallId, answer: "continue", answerAvailable: true },
      },
    })

    await expect(drainAgentWakeups(fake.pool, 2)).resolves.toBe(0)
    expect(fake.outboxUpdates).toEqual([])
    expect(fake.rows.get("scheduled_answer_1")?.publishedAt).toBeNull()
    expect(fake.rows.get("scheduled_answer_2")?.publishedAt).toBeNull()
    expect(fake.calls.filter(([sql]) => sql.includes('SELECT turn."userId"'))).toHaveLength(1)
    expect(fake.dispatchRows()).toHaveLength(0)

    fake.setLiveLease(false)
    await expect(drainAgentWakeups(fake.pool, 2)).resolves.toBe(1)
    expect(fake.rows.get("scheduled_answer_1")?.publishedAt).toBeNull()
    await expect(drainAgentWakeups(fake.pool, 2)).resolves.toBe(1)
    expect(fake.outboxUpdates).toEqual([
      { id: "scheduled_answer_2", lastError: null },
      { id: "scheduled_answer_1", lastError: null },
    ])
    expect(fake.calls.filter(([sql]) => sql.includes('UPDATE "agent_turns"') && sql.includes("SET \"status\" = 'queued'")).length).toBe(1)
    expect(fake.dispatchRows()).toHaveLength(1)
  })

  it("does not defer a scheduled continuation question attached to a child task", async () => {
    const fake = fakePool({
      turn: {
        userId: "user_1", status: "waiting_for_user", revision: wakeup.nextTurnRevision,
        source: "automation", executionMode: "canonical_task_graph", input: { automationRunMode: "scheduled" },
        rootTaskId: "root_1", hasLiveLease: true,
      },
      item: {
        status: "completed", taskId: "child_1",
        content: { waitKind: "question", questionId: wakeup.waitId, toolCallId: wakeup.toolCallId, answer: "continue", answerAvailable: true },
      },
    })

    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(1)
    expect(fake.outboxUpdates).toEqual([{ id: "outbox_1", lastError: null }])
    expect(fake.dispatchRows()).toHaveLength(1)
  })

  it("defers the exact reviewed approval wake through Root settlement until Turn lease release", async () => {
    const reviewedWakeup: AgentTurnWakeupPayload = {
      eventId: "review-wakeup", sessionId: "session_1", turnId: "turn_1",
      itemId: "agent-wait:approval:reviewed-application-review:turn_1", waitKind: "approval",
      waitId: "reviewed-application-review:turn_1", toolCallId: "review_application:turn_1",
      status: "approved", nextTurnRevision: 8,
    }
    const rootWait: NonNullable<FakeOptions["reviewedWait"]> = { status: "approved" }
    const fake = fakePool({
      payload: reviewedWakeup,
      reviewedWait: rootWait,
      turn: { userId: "user_1", status: "waiting_for_approval", revision: 8, source: "user",
        executionMode: "canonical_task_graph", input: { intent: { kind: "reviewed_application_review", version: 1,
          sourceTurnId: "source-turn", jobId: "job-1" } }, rootTaskId: "root_1", hasLiveLease: true,
        leaseOwnerId: "worker-1", leaseVersion: 3, leaseExpiresAt: new Date("2099-09-07T00:01:00.000Z") },
    })
    const privateOptions = createSettledFillWakeupOptions(fake.pool, ["user_1"])

    await expect(drainAgentWakeups(fake.pool, 1, privateOptions)).resolves.toBe(0)
    expect(fake.outboxUpdates).toEqual([])
    expect(fake.rows.get("outbox_1")?.publishedAt).toBeNull()
    expect(fake.turn).toMatchObject({ status: "waiting_for_approval", revision: 8 })
    expect(fake.dispatchRows()).toHaveLength(0)
    const rootLock = fake.calls.find(([sql]) => sql.includes('FROM "sub_agent_tasks" root'))
    expect(rootLock?.[1]).toEqual(["user_1", "session_1", "turn_1", "root_1", "worker-1", 3])

    rootWait.rootSettled = true
    await expect(drainAgentWakeups(fake.pool, 1, privateOptions)).resolves.toBe(0)
    expect(fake.outboxUpdates).toEqual([])
    expect(fake.rows.get("outbox_1")?.publishedAt).toBeNull()
    expect(fake.dispatchRows()).toHaveLength(0)

    fake.setLiveLease(false)
    await expect(drainAgentWakeups(fake.pool, 1, privateOptions)).resolves.toBe(1)
    expect(fake.outboxUpdates).toEqual([{ id: "outbox_1", lastError: null }])
    expect(fake.turn).toMatchObject({ status: "queued", revision: 9 })
    expect(fake.dispatchRows()).toHaveLength(1)
  })

  it("keeps a live approval wakeup on the ordinary resume path", async () => {
    const fake = fakePool({
      payload: approvalWakeup,
      turn: {
        userId: "user_1", status: "waiting_for_approval", revision: approvalWakeup.nextTurnRevision,
        source: "automation", executionMode: "canonical_task_graph", input: { automationRunMode: "scheduled" },
        rootTaskId: "root_1", hasLiveLease: true,
      },
      item: { status: "completed", taskId: "root_1", content: { waitKind: "approval", approvalId: "a1", toolCallId: "call_approval" } },
    })

    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(1)
    expect(fake.outboxUpdates).toEqual([{ id: "outbox_1", lastError: null }])
    expect(fake.dispatchRows()).toHaveLength(1)
  })

  it("keeps a live ordinary question wakeup on the ordinary resume path", async () => {
    const fake = fakePool({
      turn: { userId: "user_1", status: "waiting_for_user", revision: wakeup.nextTurnRevision, hasLiveLease: true },
    })

    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(1)
    expect(fake.outboxUpdates).toEqual([{ id: "outbox_1", lastError: null }])
    expect(fake.dispatchRows()).toHaveLength(1)
  })

  it("terminalizes stale revisions for an otherwise exact scheduled continuation answer", async () => {
    const fake = fakePool({
      turn: {
        userId: "user_1", status: "waiting_for_user", revision: wakeup.nextTurnRevision + 1,
        source: "automation", executionMode: "canonical_task_graph", input: { automationRunMode: "scheduled" },
        rootTaskId: "root_1", hasLiveLease: true,
      },
      item: {
        status: "completed", taskId: "root_1",
        content: { waitKind: "question", questionId: wakeup.waitId, toolCallId: wakeup.toolCallId, answer: "continue", answerAvailable: true },
      },
    })

    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(1)
    expect(fake.outboxUpdates).toEqual([{ id: "outbox_1", lastError: "turn_revision_conflict" }])
    expect(fake.dispatchRows()).toHaveLength(0)
  })

  it.each(["aborted", "archived"])("ignores a %s session before touching its Turn", async (sessionStatus) => {
    const fake = fakePool({ sessionStatus })
    await expect(resumeAgentTurn(fake.pool, wakeup)).resolves.toMatchObject({ status: "ignored" })

    expect(hasWrite(fake.calls)).toBe(false)
    expect(hasCall(fake.calls, "SELECT set_config")).toBe(false)
  })

  it.each(["aborted", "archived"])("marks a %s wakeup consumed without resuming", async (sessionStatus) => {
    const fake = fakePool({ sessionStatus })
    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(1)

    expect(hasCall(fake.calls, 'UPDATE "agent_outbox" SET "publishedAt"')).toBe(true)
    expect(hasCall(fake.calls, 'UPDATE "agent_turns"')).toBe(false)
    expect(hasCall(fake.calls, 'UPDATE "agent_sessions"')).toBe(false)
    expect(hasCall(fake.calls, "INSERT INTO")).toBe(false)
  })

  it("keeps duplicate queued delivery idempotent without item or event writes", async () => {
    const fake = fakePool({ turn: { userId: "user_1", status: "queued", revision: 7 } })
    await expect(resumeAgentTurn(fake.pool, wakeup)).resolves.toMatchObject({ status: "already_resumed" })
    expect(hasCall(fake.calls, 'SELECT "status", "content"')).toBe(false)
    expect(hasCall(fake.calls, "INSERT INTO")).toBe(false)
    expect(hasCall(fake.calls, 'UPDATE "agent_executions"')).toBe(false)
  })

  it("allows a pure canonical session with no legacy execution", async () => {
    const fake = fakePool({ execution: null })

    await expect(resumeAgentTurn(fake.pool, wakeup)).resolves.toMatchObject({ status: "resumed" })
    expect(hasCall(fake.calls, 'UPDATE "agent_executions"')).toBe(true)
  })

  it.each([
    { userId: "user-1", sessionId: "other-session", status: "waiting_for_user", error: "keep", completedAt: "keep" },
    { userId: "user-1", sessionId: wakeup.sessionId, status: "paused", error: "keep", completedAt: "keep" },
    { userId: "other-user", sessionId: wakeup.sessionId, status: "waiting_for_user", error: "keep", completedAt: "keep" },
  ])("leaves a non-claimable legacy execution unchanged: %j", async execution => {
    const fake = fakePool({ execution })

    await expect(resumeAgentTurn(fake.pool, wakeup)).resolves.toMatchObject({ status: "resumed" })
    expect(fake.execution).toEqual(execution)
  })

  it("rolls back and leaves the wakeup unpublished when legacy execution reset fails", async () => {
    const fake = fakePool({ failExecutionUpdateOnce: true })

    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(0)
    expect(hasCall(fake.calls, "ROLLBACK")).toBe(true)
    expect(fake.outboxUpdates).toEqual([{ id: "outbox_1", lastError: "processing_error" }])
    expect(fake.execution).toEqual({ userId: "user_1", sessionId: wakeup.sessionId, status: "waiting_for_user", error: "old error", completedAt: "old completion" })
    expect(fake.dispatchRows()).toHaveLength(0)
  })

  it("treats a fenced Turn update miss as an already-resumed no-op", async () => {
    const fake = fakePool({ turnUpdateRows: 0 })
    await expect(resumeAgentTurn(fake.pool, wakeup)).resolves.toMatchObject({ status: "already_resumed" })
    expect(hasCall(fake.calls, "INSERT INTO")).toBe(false)
    expect(hasCall(fake.calls, 'UPDATE "agent_sessions"')).toBe(false)
    expect(hasCall(fake.calls, "COMMIT")).toBe(true)
  })

  it("rolls back when the session closes before the resume event sequence", async () => {
    const fake = fakePool({ sessionSequenceRows: [null] })
    await expect(resumeAgentTurn(fake.pool, wakeup)).rejects.toThrow("sequence is unavailable")
    expect(hasCall(fake.calls, "ROLLBACK")).toBe(true)
    expect(hasCall(fake.calls, 'INSERT INTO "agent_events"')).toBe(false)
    expect(hasCall(fake.calls, 'INSERT INTO "agent_outbox"')).toBe(false)
  })

  it("marks duplicate wakeup rows after one Turn resume", async () => {
    const fake = fakePool({ rows: [
      { id: "duplicate_1", aggregateId: wakeup.sessionId, payload: wakeupEnvelope() },
      { id: "duplicate_2", aggregateId: wakeup.sessionId, payload: wakeupEnvelope() },
    ] })

    await expect(drainAgentWakeups(fake.pool, 2)).resolves.toBe(2)
    expect(fake.outboxUpdates).toEqual([
      { id: "duplicate_1", lastError: null },
      { id: "duplicate_2", lastError: null },
    ])
    expect(fake.calls.filter(([sql]) => sql.includes('UPDATE "agent_turns"') && sql.includes("SET \"status\" = 'queued'")).length).toBe(1)
    expect(fake.dispatchRows()).toHaveLength(1)
  })

  it("terminalizes malformed rows and continues with later wakeups", async () => {
    const fake = fakePool({ rows: [
      { id: "bad", aggregateId: wakeup.sessionId, payload: { type: "turn.wakeup" } },
      { id: "good", aggregateId: wakeup.sessionId, payload: wakeupEnvelope() },
    ] })

    await expect(drainAgentWakeups(fake.pool, 2)).resolves.toBe(2)
    expect(fake.outboxUpdates).toEqual([
      { id: "bad", lastError: "schema_invalid_payload" },
      { id: "good", lastError: null },
    ])
  })

  it("terminalizes stale or mis-scoped wakeups without changing the Turn", async () => {
    const stale = fakePool({
      rows: [{ id: "stale", aggregateId: "other_session", payload: wakeupEnvelope() }],
      turn: { userId: "user_1", status: "waiting_for_user", revision: 7 },
    })

    await expect(drainAgentWakeups(stale.pool, 1)).resolves.toBe(1)
    expect(stale.outboxUpdates).toEqual([{ id: "stale", lastError: "outbox_scope_mismatch" }])
    expect(stale.calls.some(([sql]) => sql.includes("SET \"status\" = 'queued'"))).toBe(false)

    const revision = fakePool({ rows: [{ id: "revision", aggregateId: wakeup.sessionId, payload: wakeupEnvelope() }], turn: { userId: "user_1", status: "waiting_for_user", revision: 7 } })
    await expect(drainAgentWakeups(revision.pool, 1)).resolves.toBe(1)
    expect(revision.outboxUpdates).toEqual([{ id: "revision", lastError: "turn_revision_conflict" }])
    expect(revision.calls.some(([sql]) => sql.includes("SET \"status\" = 'queued'"))).toBe(false)

    const waitKind = fakePool({
      payload: approvalWakeup,
      turn: { userId: "user_1", status: "waiting_for_user", revision: approvalWakeup.nextTurnRevision },
    })
    await expect(resumeAgentTurn(waitKind.pool, approvalWakeup)).rejects.toMatchObject({ code: "wait_scope_mismatch" })
    expect(waitKind.outboxUpdates).toEqual([])
    expect(waitKind.calls.some(([sql]) => sql.includes("SET \"status\" = 'queued'"))).toBe(false)

    const lineage = fakePool({ rows: [{ id: "lineage", aggregateId: wakeup.sessionId, payload: wakeupEnvelope() }], event: null })
    await expect(drainAgentWakeups(lineage.pool, 1)).resolves.toBe(1)
    expect(lineage.outboxUpdates).toEqual([{ id: "lineage", lastError: "event_lineage_mismatch" }])
    expect(lineage.calls.some(([sql]) => sql.includes("SET \"status\" = 'queued'"))).toBe(false)
    expect(lineage.calls.some(([sql, params]) => sql.includes('INSERT INTO "agent_outbox"') && params?.[1] === "agent.turn.dispatch")).toBe(false)

    const tool = fakePool({ rows: [{ id: "tool", aggregateId: wakeup.sessionId, payload: wakeupEnvelope() }], item: { status: "completed", content: { waitKind: "question", questionId: "q1", toolCallId: "other_call" } } })
    await expect(drainAgentWakeups(tool.pool, 1)).resolves.toBe(1)
    expect(tool.outboxUpdates).toEqual([{ id: "tool", lastError: "tool_lineage_mismatch" }])
    expect(tool.calls.some(([sql]) => sql.includes("SET \"status\" = 'queued'"))).toBe(false)
  })

  it("records transient processing failures for retry without blocking the drain", async () => {
    const fake = fakePool({ failEventOnce: true })
    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(0)
    expect(fake.outboxUpdates).toEqual([{ id: "outbox_1", lastError: "processing_error" }])
    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(1)
    expect(fake.outboxUpdates).toEqual([
      { id: "outbox_1", lastError: "processing_error" },
      { id: "outbox_1", lastError: null },
    ])
  })

  it("advances past a live scheduled wake so an earlier processing failure can retry", async () => {
    const retry = { ...wakeup, eventId: "retry_target", turnId: "queued_turn" }
    const deferred = { ...wakeup, eventId: "scheduled_later" }
    const fake = fakePool({ payload: retry, failEventOnce: true, turn: {
      userId: "user_1", status: "waiting_for_user", revision: 6, source: "automation",
      executionMode: "canonical_task_graph", input: { automationRunMode: "scheduled" },
      rootTaskId: "root_1", hasLiveLease: true,
    }, item: {
      status: "completed", taskId: null,
      content: { waitKind: "question", questionId: retry.waitId, toolCallId: retry.toolCallId,
        answer: "continue", answerAvailable: true },
    }, rows: [
      { id: "retry_target", aggregateId: "session_1", payload: wakeupEnvelope(retry), createdAt: "2026-12-01 10:00:00.000" },
      { id: "scheduled_later", aggregateId: "session_1", payload: wakeupEnvelope(deferred), createdAt: "2026-12-01 10:00:01.000" },
    ], queuedTurnId: "queued_turn" })

    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(0)
    expect(fake.outboxUpdates).toEqual([{ id: "retry_target", lastError: "processing_error" }])
    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(0)
    fake.setLiveLease(false)
    await expect(drainAgentWakeups(fake.pool, 1)).resolves.toBe(2)

    expect(fake.outboxUpdates).toEqual([
      { id: "retry_target", lastError: "processing_error" },
      { id: "retry_target", lastError: null },
      { id: "scheduled_later", lastError: null },
    ])
    expect(fake.rows.get("retry_target")?.publishedAt).not.toBeNull()
    expect(fake.rows.get("scheduled_later")?.publishedAt).not.toBeNull()
    expect(fake.dispatchRows()).toHaveLength(1)
  })

  it("continues a bounded sweep past a deferred Session but leaves its later wakes pending", async () => {
    const deferred: AgentTurnWakeupPayload = { ...wakeup, eventId: "live_scheduled", turnId: "scheduled_turn" }
    const sameSession: AgentTurnWakeupPayload = { ...wakeup, eventId: "same_session_later", turnId: "later_turn" }
    const otherSession: AgentTurnWakeupPayload = { ...wakeup, eventId: "other_session_later", sessionId: "session_2", turnId: "queued_turn" }
    const fake = fakePool({ payload: deferred, turn: { userId: "user_1", status: "waiting_for_user", revision: 6,
      source: "automation", executionMode: "canonical_task_graph", input: { automationRunMode: "scheduled" },
      rootTaskId: "scheduled_root", hasLiveLease: true }, item: { status: "completed", taskId: null,
      content: { waitKind: "question", questionId: deferred.waitId, toolCallId: deferred.toolCallId,
        answer: "continue", answerAvailable: true } }, queuedTurnId: otherSession.turnId, rows: [
      { id: "deferred_outbox", aggregateId: "session_1", payload: wakeupEnvelope(deferred), createdAt: "2026-12-01 10:00:00.000" },
      { id: "same_session_outbox", aggregateId: "session_1", payload: wakeupEnvelope(sameSession), createdAt: "2026-12-01 10:00:01.000" },
      { id: "other_session_outbox", aggregateId: "session_2", payload: wakeupEnvelope(otherSession), createdAt: "2026-12-01 10:00:02.000" },
    ] })

    await expect(drainAgentWakeups(fake.pool, 3)).resolves.toBe(1)

    expect(fake.rows.get("deferred_outbox")?.publishedAt).toBeNull()
    expect(fake.rows.get("same_session_outbox")?.publishedAt).toBeNull()
    expect(fake.rows.get("other_session_outbox")?.publishedAt).not.toBeNull()
    expect(fake.outboxUpdates).toEqual([{ id: "other_session_outbox", lastError: null }])
    expect(fake.turn).toMatchObject({ status: "waiting_for_user", hasLiveLease: true })
    expect(fake.dispatchRows()).toHaveLength(0)
  })

  it("holds only the nominated settled Fill wake and continues to an ordinary question", async () => {
    const fake = fakePool({ rows: [
      { id: "settled_fill", aggregateId: "session_1", payload: settledSubmitEnvelope() },
      { id: "ordinary_question", aggregateId: "session_1", payload: wakeupEnvelope() },
    ] })
    holdControl.holdIds = ["settled_fill"]
    const options = createSettledFillWakeupOptions(fake.pool, ["user_1"])

    await expect(drainAgentWakeups(fake.pool, 2, options)).resolves.toBe(2)
    expect(fake.outboxUpdates).toEqual([
      { id: "settled_fill", lastError: "settled_fill_approval_held" },
      { id: "ordinary_question", lastError: null },
    ])
    expect(fake.turn).toMatchObject({ status: "queued" })
    expect(fake.dispatchRows()).toHaveLength(1)
  })

  it("stops a private drain after its active wake transaction and leaves the next wake pending", async () => {
    let finishAck!: () => void
    const heldAck = new Promise<void>(resolve => { finishAck = resolve })
    const beforeWakeAck = vi.fn(async () => heldAck)
    const fake = fakePool({ beforeWakeAck, rows: [
      { id: "settled_fill", aggregateId: "session_1", payload: settledSubmitEnvelope() },
      { id: "subsequent_question", aggregateId: "session_1", payload: wakeupEnvelope() },
    ] })
    holdControl.holdIds = ["settled_fill"]
    const consumer = startAgentWakeupConsumer(fake.pool, createSettledFillWakeupOptions(fake.pool, ["user_1"]))
    try {
      await vi.waitFor(() => expect(beforeWakeAck).toHaveBeenCalledExactlyOnceWith("settled_fill"))
      const closing = consumer.close()
      const joined = vi.fn()
      void closing.then(joined)
      await Promise.resolve()
      expect(joined).not.toHaveBeenCalled()
      finishAck()
      await closing

      expect(fake.outboxUpdates).toEqual([{ id: "settled_fill", lastError: "settled_fill_approval_held" }])
      expect(fake.rows.get("subsequent_question")?.publishedAt).toBeNull()
      expect(fake.dispatchRows()).toHaveLength(0)
      expect(fake.calls.filter(([sql]) => sql.includes('AS "nominatedOwnerUserId"'))).toHaveLength(1)
    } finally {
      finishAck()
      await consumer.close()
    }
  })

  it("continues later rows after a protected hint has a transient proof failure", async () => {
    const fake = fakePool({ rows: [
      { id: "settled_fill", aggregateId: "session_1", payload: settledSubmitEnvelope() },
      { id: "ordinary_question", aggregateId: "session_1", payload: wakeupEnvelope() },
    ] })
    holdControl.errorIds = ["settled_fill"]
    const options = createSettledFillWakeupOptions(fake.pool, ["user_1"])

    await expect(drainAgentWakeups(fake.pool, 2, options)).resolves.toBe(1)
    expect(fake.outboxUpdates).toEqual([
      { id: "settled_fill", lastError: "processing_error" },
      { id: "ordinary_question", lastError: null },
    ])
    expect(fake.rows.get("settled_fill")?.publishedAt).toBeNull()
    expect(fake.dispatchRows()).toHaveLength(1)
  })

  it("does not generic-resume a hint that became a protected submit wake before row lock", async () => {
    const fake = fakePool({ rows: [
      { id: "changed_wake", aggregateId: "session_1", payload: wakeupEnvelope() },
    ], currentPayload: settledSubmitEnvelope() })
    const options = createSettledFillWakeupOptions(fake.pool, ["user_1"])

    await expect(drainAgentWakeups(fake.pool, 1, options)).resolves.toBe(0)
    expect(fake.outboxUpdates).toEqual([{ id: "changed_wake", lastError: "processing_error" }])
    expect(fake.rows.get("changed_wake")?.publishedAt).toBeNull()
    expect(fake.turn).toMatchObject({ status: "waiting_for_user" })
    expect(fake.dispatchRows()).toHaveLength(0)
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
  })

  it("keeps rejected submit approvals on the ordinary wake path in private mode", async () => {
    const rejected: AgentTurnWakeupPayload = {
      ...approvalWakeup, itemId: "agent-wait:approval:application-fill:application_1:turn_1",
      waitId: "application-fill:application_1:turn_1", toolCallId: "application-submit:application_1", status: "rejected",
    }
    const fake = fakePool({ payload: rejected, rows: [
      { id: "rejected_submit", aggregateId: "session_1", payload: wakeupEnvelope(rejected) },
    ], item: { status: "completed", taskId: null, content: {
      waitKind: "approval", approvalId: rejected.waitId, toolCallId: rejected.toolCallId,
    } } })
    const options = createSettledFillWakeupOptions(fake.pool, ["user_1"])

    await expect(drainAgentWakeups(fake.pool, 1, options)).resolves.toBe(1)
    expect(fake.outboxUpdates).toEqual([{ id: "rejected_submit", lastError: null }])
    expect(fake.turn).toMatchObject({ status: "queued" })
    expect(fake.dispatchRows()).toHaveLength(1)
  })
})

describe("private pre-intent Fill wake intake", () => {
  it("rolls back a failed private wake before ordinary dispatch or acknowledgement", async () => {
    const wake = settledSubmitEnvelope()
    const payload: AgentTurnWakeupPayload = { eventId: wake.eventId, sessionId: wake.sessionId, turnId: wake.turnId,
      itemId: wake.itemId, waitKind: "approval", status: "approved", waitId: wake.payload.waitId,
      toolCallId: wake.payload.toolCallId, nextTurnRevision: wake.payload.nextTurnRevision }
    const fake = fakePool({ payload, rows: [{ id: "private_wake", aggregateId: wake.sessionId, payload: wake }] })
    const prepared = prepareApplicationFillTerminalOnlyWake(fake.pool, "user_1")
    expect(prepared.nominate({ userId: "user_1", sessionId: wake.sessionId, fillTurnId: wake.turnId, rootTaskId: "root_1",
      applicationTaskId: "application_1", jobId: "job_1", approvalId: payload.waitId, fillerTaskId: "filler",
      fillerAttemptCount: 1, priorLeaseVersion: 1 })).toBe(true)
    runTerminalOnlyWake.mockImplementationOnce(async (client: pg.PoolClient) => {
      await client.query(`UPDATE "agent_turns" SET "status" = 'queued'`)
      throw new Error("private wake lost its dispatch proof")
    })
    await expect(drainAgentWakeups(fake.pool, 1, { applicationFillTerminalOnlyWake: prepared.capability })).resolves.toBe(0)
    expect(runTerminalOnlyWake).toHaveBeenCalledWith(fake.client, fake.pool, prepared.capability,
      expect.objectContaining({ id: "private_wake" }))
    expect(fake.turn?.status).toBe("waiting_for_approval")
    expect(fake.dispatchRows()).toEqual([])
    expect(fake.rows.get("private_wake")?.publishedAt).toBeNull()
    expect(fake.outboxUpdates).toEqual([{ id: "private_wake", lastError: "processing_error" }])
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
    expect(fake.calls.some(([sql]) => sql.includes('WHERE "id" = $1 AND "topic" = $2 FOR UPDATE'))).toBe(false)
  })
})
