import { createHash } from "node:crypto"
import type { Pool, PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { REVIEWED_APPLICATION_FILL_BROWSER_START_SCHEMA, REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA } from "@jobcopilot/shared"
import { withExactSubmissionWrite } from "../db/submission-guard.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import {
  parseSettledApprovedFillResumeOutboxRow, SETTLED_APPROVED_FILL_RESUME_TOPIC, stageSettledApprovedFillResumeInTransaction,
} from "./settled-approved-fill-resume-outbox.js"

const at = (second: number) => new Date(Date.UTC(2026, 11, 2, 0, 0, second))
const ids = {
  userId: "owner", sessionId: "session", fillTurnId: "fill-turn", applicationTaskId: "application-task",
  jobId: "job", receiptId: "original-approval", constraintHash: "a".repeat(64),
}
const workerTaskId = "apply-submit-" + createHash("sha256").update(JSON.stringify([ids.applicationTaskId, ids.fillTurnId, ids.receiptId])).digest("hex")
const intent: SubmitOutboxIntent = { ...ids, workerTaskId, submitPayload: {
  ...ids, operation: "submit", applyUrl: "https://synthetic.invalid/apply", personaId: "server-side", resumePath: "",
} }
const { receiptId: approvalId, ...scope } = ids
const execution = { ...scope, approvalId, workerTaskId, executionId: "execution-1" }
const observed = { ...scope, approvalId, receiptId: approvalId, workerTaskId, terminalState: "completed", attemptsMade: 1, attempts: 3 }
const terminalEventId = "terminal-observation-1"
const original = {
  rootTaskId: "root-fill", submissionAttemptId: "attempt-1", fillerTaskId: "filler",
  fillerAttemptCount: 1, consumedAt: at(2), attemptUpdatedAt: at(4),
  turnInput: { reviewedApplicationMaterialSource: { schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId: "review-source-turn" } } as unknown,
}
const reviewedHash = `sha256:${"f".repeat(64)}`
const browser = {
  schemaVersion: REVIEWED_APPLICATION_FILL_BROWSER_START_SCHEMA, applicationTaskId: ids.applicationTaskId,
  userId: ids.userId, sessionId: ids.sessionId, fillTurnId: ids.fillTurnId, jobId: ids.jobId,
  fillerTaskId: original.fillerTaskId, attemptCount: 1, leaseOwner: "retired-filler-owner", leaseExpiresAt: at(3).toISOString(),
  sourceTurnId: "review-source-turn", rootTaskId: "review-source-root", graphRevision: 1,
  writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "reviewer-tool",
  artifactId: "reviewed-artifact", version: 1, reviewHash: reviewedHash, contentHash: reviewedHash, sourceDigest: reviewedHash,
}
type Event = { id: string; type: string; actor: string; body: string; createdAt: Date; data: Record<string, unknown> }
type Outbox = { id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: Record<string, unknown> }
const event = (id: string, type: string, body: string, createdAt: Date, data: Event["data"]): Event =>
  ({ id, type, body, actor: "worker", createdAt, data })

function fixture(insertedCount: number | null = 1) {
  const state = {
    scopeRows: [{ ...original }],
    eventRows: [
      event("browser-start", "reviewed_application_fill_browser_started", "Reviewed application material bound to browser-start attempt.", at(1), browser),
      event(`evt_${execution.executionId}`, "submission_execution_started", "Submit execution started", at(3), execution),
      event("settled-1", "submission_execution_settled", "Submit execution settled", at(5), execution),
      event(terminalEventId, "submission_terminal_observed", "Worker observed a final terminal submit delivery", at(6), observed),
    ],
    outbox: [] as Outbox[],
  }
  const query = vi.fn(async (sql: string, values: readonly string[] = []) => {
    if (sql.includes('FROM "application_tasks" app')) return { rows: state.scopeRows }
    if (sql.includes('FROM "application_task_events"')) return { rows: state.eventRows }
    if (sql.startsWith('INSERT INTO "agent_outbox"')) {
      const [id, topic, aggregateId, idempotencyKey, json] = values
      if (state.outbox.some(row => row.id === id || row.idempotencyKey === idempotencyKey)) return { rowCount: 0 }
      state.outbox.push({ id: id!, topic: topic!, aggregateId: aggregateId!, idempotencyKey: idempotencyKey!, payload: JSON.parse(json!) })
      return { rowCount: insertedCount }
    }
    if (sql.includes('FROM "agent_outbox"')) {
      return { rows: state.outbox.filter(row => row.id === values[0] || row.idempotencyKey === values[1]) }
    }
    throw new Error("Unexpected staging SQL")
  })
  const client = { query } as unknown as PoolClient
  return { state, query, stage: (native = intent, observation = terminalEventId) =>
    stageSettledApprovedFillResumeInTransaction(client, native, observation) }
}

describe("settled approved Fill resume outbox", () => {
  it("stages one closed receipt with the exact earlier execution and replays it by identity", async () => {
    const { state, query, stage } = fixture()
    expect(await stage()).toBe("staged")
    const record = state.outbox[0]!
    const digest = createHash("sha256").update(JSON.stringify([ids.applicationTaskId, ids.fillTurnId])).digest("hex")
    expect(record).toEqual({ aggregateId: ids.sessionId, topic: SETTLED_APPROVED_FILL_RESUME_TOPIC,
      id: `settled-fill-resume-outbox-${digest}`, idempotencyKey: `settled-fill-resume:${digest}`,
      payload: { schemaVersion: "agent-harness.v2.settled-approved-fill-resume.v1", ...scope, approvalId, workerTaskId,
        rootTaskId: original.rootTaskId, submissionAttemptId: original.submissionAttemptId, executionId: execution.executionId,
        startedEventId: `evt_${execution.executionId}`, settledEventId: "settled-1", terminalEventId },
    })
    expect(parseSettledApprovedFillResumeOutboxRow(record)).toEqual(record)
    expect(await stage()).toBe("duplicate")
    expect(state.outbox).toStrictEqual([record])
    const sql = query.mock.calls.map(([statement]) => statement).join("\n")
    expect(sql).toContain("current_setting('app.user_id', true)")
    expect(sql).toContain('AND root."closedAt" IS NULL')
    expect(sql).toContain('AND attempt."state"=\'submitted\'')
    expect(sql).toContain('AND approval."status"=\'consumed\'')
    expect(sql).toContain('AND dispatch."payload"=$10::jsonb')
    expect(sql).toContain('AND stopped."type"=\'turn.interrupted\'')
    expect(sql).toContain("ON CONFLICT DO NOTHING")
    expect(sql).not.toMatch(/FOR (?:UPDATE|SHARE)|pg_advisory|BEGIN|COMMIT|agent\.turn\.dispatch/)
    expect(query.mock.calls[0]?.[1]?.slice(0, 8)).toEqual([
      ids.applicationTaskId, ids.userId, ids.jobId, ids.sessionId, ids.fillTurnId, approvalId, ids.constraintHash, workerTaskId,
    ])
  })

  it("rejects a wrong-scope callback before staging even when an event ID was supplied", async () => {
    const { state, stage } = fixture()
    const userId = "different-owner"
    expect(await stage({ ...intent, userId, submitPayload: { ...intent.submitPayload, userId } })).toBe("unavailable")
    expect(state.outbox).toEqual([])
    expect(await stage(intent, "other-observation")).toBe("unavailable")
  })

  it("leaves a closed or superseded original unavailable and does not consult the event list", async () => {
    const { state, query, stage } = fixture()
    state.scopeRows = []
    expect(await stage()).toBe("unavailable")
    expect(query).toHaveBeenCalledTimes(1)
    expect(state.outbox).toEqual([])
  })

  it("rejects a legacy Fill without the persisted reviewed-source nomination", async () => {
    const { state, query, stage } = fixture()
    state.scopeRows[0] = { ...original, turnInput: { reviewedApplicationMaterialSource: {
      schemaVersion: "unknown", sourceTurnId: "review-source-turn",
    } } }
    expect(await stage()).toBe("unavailable")
    expect(query).toHaveBeenCalledTimes(1)
    expect(state.outbox).toEqual([])
  })

  it.each([
    ["observation before settlement", 3, { createdAt: at(4) }],
    ["observation before execution", 3, { createdAt: at(2) }],
    ["old owned start ID", 1, { id: "evt_old-execution" }],
    ["redelivered execution", 2, { data: { ...execution, executionId: "new-execution" } }],
    ["event from another scope", 3, { data: { ...observed, userId: "other-owner" } }],
    ["extra terminal payload key", 3, { data: { ...observed, unexpected: true } }],
    ["terminal failure", 3, { data: { ...observed, attemptsMade: 3, terminalState: "failed" } }],
    ["non-worker actor", 3, { actor: "user" }],
  ] as const)("rejects an incompatible receipt with %s", async (_label, position, change) => {
    const { state, stage } = fixture()
    state.eventRows[position] = { ...state.eventRows[position]!, ...change }
    expect(await stage()).toBe("unavailable")
    expect(state.outbox).toEqual([])
  })

  it("rejects duplicate starts or terminal events instead of selecting the newest one", async () => {
    const { state, stage } = fixture()
    state.eventRows.push({ ...state.eventRows[1]!, id: "evt_second-start" })
    expect(await stage()).toBe("unavailable")
    state.eventRows[4] = { ...state.eventRows[3]!, id: "second-terminal" }
    expect(await stage()).toBe("unavailable")
    expect(state.outbox).toEqual([])
  })

  it("fails closed on a changed Attempt, execution or aggregate under the original immutable key", async () => {
    const { state, stage } = fixture()
    expect(await stage()).toBe("staged")
    const record = state.outbox[0]!
    state.scopeRows[0] = { ...original, submissionAttemptId: "replacement-attempt" }
    await expect(stage()).rejects.toThrow("settled_fill_resume_outbox_write_unconfirmed")
    state.scopeRows[0] = original
    const newer = { ...execution, executionId: "execution-2" }
    state.eventRows[1] = { ...state.eventRows[1]!, id: "evt_execution-2", data: newer }
    state.eventRows[2] = { ...state.eventRows[2]!, data: newer }
    await expect(stage()).rejects.toThrow("settled_fill_resume_outbox_write_unconfirmed")
    expect(state.outbox).toStrictEqual([record])
    expect(parseSettledApprovedFillResumeOutboxRow({ ...record, aggregateId: "other-session" })).toBeNull()
  })

  it("rejects unrecognized or surplus envelope and payload fields", async () => {
    const { state, stage } = fixture()
    expect(await stage()).toBe("staged")
    const record = state.outbox[0]!
    const readGetter = vi.fn(() => observed.terminalState)
    expect(parseSettledApprovedFillResumeOutboxRow({ ...record, publishedAt: null })).toBeNull()
    expect(parseSettledApprovedFillResumeOutboxRow({ ...record, topic: "agent.turn.dispatch" })).toBeNull()
    expect(parseSettledApprovedFillResumeOutboxRow({ ...record, payload: { ...record.payload, schemaVersion: "other" } })).toBeNull()
    expect(parseSettledApprovedFillResumeOutboxRow({ ...record, payload: { ...record.payload, workerTaskId: "other" } })).toBeNull()
    expect(parseSettledApprovedFillResumeOutboxRow({ ...record, payload: { ...record.payload, terminalEventId: " " } })).toBeNull()
    expect(parseSettledApprovedFillResumeOutboxRow({ ...record, payload: Object.defineProperty({
      ...record.payload,
    }, "terminalEventId", { get: readGetter }) })).toBeNull()
    expect(readGetter).not.toHaveBeenCalled()
  })

  it("requires a single exact outbox readback after conflict", async () => {
    const { state, stage } = fixture()
    expect(await stage()).toBe("staged")
    const record = state.outbox[0]!
    state.outbox = [{ ...record, id: "other-id" }, { ...record, idempotencyKey: "other-key" }]
    await expect(stage()).rejects.toThrow("settled_fill_resume_outbox_write_unconfirmed")
    expect(state.outbox).toHaveLength(2)
  })

  it("leaves an incompatible immutable outbox receipt unconfirmed without overwriting it", async () => {
    const { state, stage } = fixture()
    expect(await stage()).toBe("staged")
    const record = state.outbox[0]!
    const incompatible = { ...record, payload: { ...record.payload, terminalEventId: "other-terminal-event" } }
    state.outbox = [incompatible]
    expect(parseSettledApprovedFillResumeOutboxRow(incompatible)).toEqual(incompatible)
    await expect(stage()).rejects.toThrow("settled_fill_resume_outbox_write_unconfirmed")
    expect(state.outbox).toStrictEqual([incompatible])
  })

  it("treats a missing insert acknowledgement as retryable instead of a definitive conflict", async () => {
    const { query, stage } = fixture(null)
    await expect(stage()).rejects.toThrow("settled_fill_resume_outbox_write_unconfirmed")
    expect(query.mock.calls).toHaveLength(3)
  })

  it("uses the observation transaction client and leaves rollback to its caller", async () => {
    const test = fixture()
    const trace: string[] = []
    const failure = new Error("observer acknowledgment failed")
    const release = vi.fn()
    const query = vi.fn(async (sql: string, values?: readonly string[]) => {
      if (sql === "BEGIN") { trace.push("begin"); return { rows: [] } }
      if (sql.startsWith("SELECT set_config")) return { rows: [] }
      if (sql.includes("FOR UPDATE")) {
        trace.push("fence")
        return { rows: [{ id: "scoped-row", ...scope, fillTurnSessionId: ids.sessionId, fillTurnUserId: ids.userId }] }
      }
      if (sql === "ROLLBACK") { trace.push("rollback"); test.state.outbox = []; return { rows: [] } }
      if (sql.startsWith("INSERT")) trace.push("staged")
      return test.query(sql, values)
    })
    const connect = vi.fn(async () => ({ query, release }))
    const pool = { connect } as unknown as Pool
    await expect(withExactSubmissionWrite(pool, { ...scope, approvalId }, "terminal_observation", async client => {
      expect(await stageSettledApprovedFillResumeInTransaction(client, intent, terminalEventId)).toBe("staged")
      throw failure
    })).rejects.toBe(failure)
    expect(trace).toEqual(["begin", "fence", "fence", "fence", "fence", "fence", "staged", "rollback"])
    expect(connect).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
    expect(test.state.outbox).toEqual([])
    expect(await test.stage()).toBe("staged")
  })
})
