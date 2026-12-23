import type { Pool, PoolClient } from "pg"
import { parseReviewedApplicationFillBrowserStartEvent } from "@jobcopilot/shared"
import { describe, expect, it, vi } from "vitest"
import {
  hasCommittedReviewedSubmissionStopBeforeRelease,
  persistReviewedSubmissionStopBeforeRelease,
  REVIEWED_SUBMISSION_STOP_EVENT,
  REVIEWED_SUBMISSION_STOP_SCHEMA,
  STOPPED_BEFORE_SUBMISSION_MESSAGE,
} from "./reviewed-application-submit-stop.js"

const scope = {
  userId: "user_1", sessionId: "session_1", turnId: "turn_1", fillTurnId: "turn_1",
  applicationTaskId: "task_1", jobId: "job_1", approvalId: "approval_1", constraintHash: "a".repeat(64),
  workerTaskId: "worker_1", executionId: "execution_1",
}
const proof = { sourceTurnId: "source_1", reservationId: "attempt_1", artifactHash: "b".repeat(64), consumedAt: "2000-01-01T00:02:00.000Z" }
const browserData = {
  schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1",
  userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, jobId: scope.jobId,
  applicationTaskId: scope.applicationTaskId, fillerTaskId: "filler_1", attemptCount: 2, leaseOwner: "fill_worker",
  leaseExpiresAt: "2000-01-01T00:03:00.000Z", jobIdProof: scope.jobId,
  sourceTurnId: proof.sourceTurnId, rootTaskId: "root_1", graphRevision: 7, writerTaskId: "writer_1",
  reviewerTaskId: "reviewer_1", reviewerToolCallId: "review_call_1", reviewHash: "sha256:" + "c".repeat(64),
  artifactId: "artifact_1", version: 3, contentHash: "sha256:" + "d".repeat(64), sourceDigest: "sha256:" + "e".repeat(64),
}
const binding = Object.fromEntries(Object.entries(browserData).filter(([key]) => key !== "jobIdProof"))
const marker = {
  id: `evt_${scope.executionId}`, actor: "worker", data: {
    executionId: scope.executionId, workerTaskId: scope.workerTaskId, applicationTaskId: scope.applicationTaskId,
    userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId,
    approvalId: scope.approvalId, constraintHash: scope.constraintHash,
  },
}
const accepted = {
  id: "event_input_1", sequence: 17n, actor: "user", itemId: "item_input_1", taskId: null,
  correlationId: scope.turnId, causationId: null, idempotencyKey: "agent-command:client_1",
  payload: { inputId: "input_1", clientMessageId: "client_1", delivery: "steer", source: "user", disposition: "interrupted" },
}
const interruption = {
  id: "event_interrupt_1", actor: "orchestrator", itemId: null, taskId: null,
  correlationId: scope.turnId, causationId: null, idempotencyKey: "agent-command:client_1:turn-interrupted",
  payload: { turnId: scope.turnId, reason: "command_interrupt" },
}

type Options = {
  interruptActor?: string; interruptReason?: string; inputActor?: string; disposition?: string
  acceptedDelivery?: string; inputDelivery?: string
  inputOwner?: string; inputTurn?: string; inputSequence?: string; duplicateInterrupt?: boolean; duplicateAccepted?: boolean
  readStopUnavailable?: boolean
}

function fixture(options: Options = {}) {
  const state = {
    task: { status: "filling", checkpoint: "submission_request_started", workerTaskId: scope.workerTaskId },
    job: { status: "saved", workflowState: "submitting" }, attemptState: "reserved", approvalStatus: "consumed",
    stopEvents: [] as Array<{ id: string; actor: string; type: string; data: unknown }>,
    browser: { id: "browser_start_1", actor: "worker", data: binding, createdAt: new Date("2000-01-01T00:01:00.000Z") },
    interruptions: [{ ...interruption, actor: options.interruptActor ?? interruption.actor,
      payload: { ...interruption.payload, reason: options.interruptReason ?? interruption.payload.reason } }],
    accepted: [{ ...accepted, actor: options.inputActor ?? accepted.actor,
      payload: { ...accepted.payload, delivery: options.acceptedDelivery ?? accepted.payload.delivery,
        disposition: options.disposition ?? accepted.payload.disposition } }],
    input: { id: "input_1", acceptedSequence: options.inputSequence ?? "17", delivery: options.inputDelivery ?? "steer", userId: options.inputOwner ?? scope.userId,
      sessionId: scope.sessionId, targetTurnId: options.inputTurn ?? scope.turnId, clientMessageId: "client_1" },
  }
  if (options.duplicateInterrupt) state.interruptions.push({ ...state.interruptions[0]!, id: "duplicate_interrupt" })
  if (options.duplicateAccepted) state.accepted.push({ ...state.accepted[0]!, id: "duplicate_input" })
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    const result = (rows: unknown[]) => ({ rows, rowCount: rows.length })
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) return result([])
    if (sql.startsWith('SELECT "id" FROM "agent_sessions"')) return result([{ id: scope.sessionId }])
    if (sql.startsWith('SELECT "id" FROM "agent_turns"')) return result([{ id: scope.turnId }])
    if (sql.includes("sub_agent_tasks")) return result([{ id: "filler_1", attemptCount: 2 }])
    if (sql.startsWith('SELECT "sessionId"') && sql.includes('FROM "application_tasks"')) {
      return result([{ sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, fillTurnSessionId: scope.sessionId, fillTurnUserId: scope.userId }])
    }
    if (sql.startsWith('SELECT "id" FROM "Job"')) return result([{ id: scope.jobId }])
    if (sql.includes('FROM "agent_events"') && sql.includes("turn.interrupted")) {
      return result(state.interruptions.filter(event => event.actor === "orchestrator"))
    }
    if (sql.includes('FROM "agent_events"') && sql.includes("input.accepted")) return result(state.accepted)
    if (sql.includes('FROM "agent_inputs"')) {
      const [inputId, sessionId, userId, turnId, clientMessageId] = values
      return result(state.input.id === inputId && state.input.sessionId === sessionId && state.input.userId === userId
        && state.input.targetTurnId === turnId && state.input.clientMessageId === clientMessageId
        ? [{ ...state.input, delivery: state.input.delivery }] : [])
    }
    if (sql.includes('FROM "application_task_events"') && sql.includes("reviewed_application_fill_browser_started")) {
      return result([state.browser])
    }
    if (sql.startsWith('SELECT "id","actor","data" FROM "application_task_events"') && sql.includes('"id"=$1')
      && String(values[0]).startsWith("evt_stopped_")) {
      return result(state.stopEvents.filter(event => event.id === values[0]))
    }
    if (sql.startsWith('SELECT "id","actor","data" FROM "application_task_events"') && sql.includes('"type"=$2')) {
      if (options.readStopUnavailable) throw new Error("injected stop receipt read failure")
      return result(state.stopEvents.filter(event => event.type === values[1] && (event.data as Record<string, unknown>).executionId === values[2]))
    }
    if (sql.includes("submission_execution_started")) return result([marker])
    if (sql.startsWith('SELECT "id","state","artifactHash","constraintHash" FROM "submission_attempt"')) {
      return result([{ id: proof.reservationId, state: state.attemptState, artifactHash: proof.artifactHash, constraintHash: scope.constraintHash }])
    }
    if (sql.startsWith('SELECT "status","scopeHash"')) return result([{
      status: state.approvalStatus, scopeHash: scope.constraintHash, toolCallId: `application-submit:${scope.applicationTaskId}`,
      resourceHash: proof.artifactHash, consumedAt: new Date(proof.consumedAt),
    }])
    if (sql.startsWith('SELECT task."status"')) return result([{
      status: state.task.status, checkpoint: state.task.checkpoint, workerTaskId: state.task.workerTaskId,
      jobStatus: state.job.status, workflowState: state.job.workflowState,
    }])
    if (sql.startsWith('SELECT "id","actor","data","createdAt" FROM "application_task_events"')) return result([state.browser])
    if (sql.startsWith('INSERT INTO "application_task_events"')) {
      state.stopEvents.push({ id: String(values[0]), actor: "worker", type: String(values[2]), data: JSON.parse(String(values[4])) as unknown })
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE "application_tasks"')) {
      state.task = { status: "failed", checkpoint: "turn_stopped_before_submit", workerTaskId: scope.workerTaskId }
      return result([{ id: scope.applicationTaskId }])
    }
    if (sql.startsWith('UPDATE "Job"')) {
      state.job = { status: "saved", workflowState: "ready_to_apply" }
      return result([{ id: scope.jobId }])
    }
    throw new Error("Unexpected stop witness query: " + sql)
  })
  const client = { query } as unknown as PoolClient
  const connect = vi.fn(async () => ({ query, release: vi.fn() }))
  return { state, client, query, pool: { connect } as unknown as Pool }
}

describe("reviewed submission stop before request release", () => {
  it("persists an exact user command witness and terminalizes the same attempt in the caller transaction", async () => {
    const test = fixture()
    await expect(persistReviewedSubmissionStopBeforeRelease(test.client, scope, proof)).resolves.toBe(true)
    expect(test.state.stopEvents).toHaveLength(1)
    expect(test.state.stopEvents[0]).toMatchObject({
      id: `evt_stopped_${scope.executionId}`, type: REVIEWED_SUBMISSION_STOP_EVENT,
      data: {
        schemaVersion: REVIEWED_SUBMISSION_STOP_SCHEMA, executionId: scope.executionId,
        workerTaskId: scope.workerTaskId, applicationTaskId: scope.applicationTaskId,
        approvalId: scope.approvalId, reservationId: proof.reservationId,
        interruptEventId: interruption.id, inputEventId: accepted.id, inputId: "input_1",
      },
    })
    expect(parseReviewedApplicationFillBrowserStartEvent((test.state.stopEvents[0]?.data as Record<string, unknown>).browserStartBinding)).not.toBeNull()
    expect(test.state.task).toEqual({ status: "failed", checkpoint: "turn_stopped_before_submit", workerTaskId: scope.workerTaskId })
    expect(test.state.job).toEqual({ status: "saved", workflowState: "ready_to_apply" })
    expect(test.state.attemptState).toBe("reserved")
    expect(test.state.approvalStatus).toBe("consumed")
    const writeCalls = test.query.mock.calls.filter(([sql]) => sql.startsWith("INSERT INTO") || sql.startsWith("UPDATE"))
    expect(writeCalls.map(([sql]) => sql)).toEqual([
      expect.stringContaining("INSERT INTO \"application_task_events\""),
      expect.stringContaining("UPDATE \"application_tasks\""),
      expect.stringContaining("UPDATE \"Job\""),
    ])
    expect(test.query).not.toHaveBeenCalledWith("COMMIT")
    const confirmed = await hasCommittedReviewedSubmissionStopBeforeRelease(test.pool, scope)
    expect(confirmed).toBe(true)
  })

  it.each([
    ["system interrupt", { interruptActor: "system" }],
    ["other reason", { interruptReason: "runtime_shutdown" }],
    ["non-user input", { inputActor: "system" }],
    ["non-interrupt disposition", { disposition: "accepted" }],
    ["follow-up accepted event", { acceptedDelivery: "follow_up" }],
    ["follow-up stored input", { inputDelivery: "follow_up" }],
    ["mismatched accepted and stored delivery", { acceptedDelivery: "steer", inputDelivery: "follow_up" }],
    ["foreign owner input", { inputOwner: "another_user" }],
    ["different target Turn", { inputTurn: "another_turn" }],
    ["different accepted sequence", { inputSequence: "18" }],
    ["ambiguous interrupt", { duplicateInterrupt: true }],
    ["ambiguous accepted event", { duplicateAccepted: true }],
  ] as const)("does not write a stop outcome for %s", async (_label, options) => {
    const test = fixture(options)
    await expect(persistReviewedSubmissionStopBeforeRelease(test.client, scope, proof)).resolves.toBe(false)
    expect(test.state.stopEvents).toHaveLength(0)
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE") || sql.startsWith("INSERT"))).toBe(false)
  })

  it("treats drifted terminal rows as non-authoritative during outcome projection", async () => {
    const test = fixture()
    await persistReviewedSubmissionStopBeforeRelease(test.client, scope, proof)
    test.state.job.workflowState = "submitting"
    await expect(hasCommittedReviewedSubmissionStopBeforeRelease(test.pool, scope)).resolves.toBe(false)
    expect(STOPPED_BEFORE_SUBMISSION_MESSAGE).toContain("before the application submission request started")
  })

  it.each(["receipt", "reservation", "approval", "browser proof"] as const)("rejects changed %s during stop outcome readback", async changed => {
    const test = fixture()
    await persistReviewedSubmissionStopBeforeRelease(test.client, scope, proof)
    if (changed === "receipt") (test.state.stopEvents[0]!.data as Record<string, unknown>).startMarkerId = "evt_other"
    if (changed === "reservation") test.state.attemptState = "submitted"
    if (changed === "approval") test.state.approvalStatus = "approved"
    if (changed === "browser proof") test.state.browser.data = { ...binding, sourceDigest: "sha256:" + "f".repeat(64) }
    await expect(hasCommittedReviewedSubmissionStopBeforeRelease(test.pool, scope)).resolves.toBe(false)
  })

  it("keeps database readback errors on the uncertain path", async () => {
    const test = fixture({ readStopUnavailable: true })
    await persistReviewedSubmissionStopBeforeRelease(test.client, scope, proof)
    await expect(hasCommittedReviewedSubmissionStopBeforeRelease(test.pool, scope)).resolves.toBe(false)
    expect(test.query).toHaveBeenCalledWith("ROLLBACK")
  })
})
