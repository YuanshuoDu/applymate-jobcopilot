import { describe, expect, it, vi } from "vitest"
import { redactAgentEvent } from "@jobcopilot/shared"
import type { PoolClient } from "pg"
import { recordReviewedApplicationSubmitStop } from "./reviewed-application-submit-stop.js"

const scope = {
  userId: "user_1", sessionId: "session_1", turnId: "turn_1", fillTurnId: "turn_1", applicationTaskId: "task_1",
  jobId: "job_1", approvalId: "approval_1", constraintHash: "a".repeat(64), workerTaskId: "worker_1", executionId: "execution_1",
}
const itemId = "12345678-1234-4234-8234-123456789abc"
const inputId = "abcdef12-1234-4234-8234-123456789abc"
const routing = { sessionId: scope.sessionId, turnId: scope.turnId, itemId, taskId: null, actor: "user",
  correlationId: scope.turnId, causationId: null, outboxTopic: "agent.session.event" }
function witness() {
  const eventPayload = redactAgentEvent({ type: "input.accepted", body: "", routing, data: {
    inputId, clientMessageId: "contact@example.test", delivery: "steer", source: "user", disposition: "interrupted",
  } }).data
  const interruptedPayload = redactAgentEvent({ type: "turn.interrupted", body: "",
    routing: { ...routing, itemId: null, actor: "orchestrator" }, data: { turnId: scope.turnId, reason: "command_interrupt" } }).data
  return {
    inputId, inputUserId: scope.userId, inputSessionId: scope.sessionId, inputTurnId: scope.turnId,
    clientMessageId: "contact@example.test", delivery: "steer", acceptedSequence: "12", eventId: "event_accepted",
    eventItemId: itemId, eventSequence: "12", eventActor: "user", eventTaskId: null, eventCorrelationId: scope.turnId,
    eventCausationId: null, eventKey: "agent-command:contact@example.test", eventPayload,
    interruptedId: "event_stopped", interruptedSequence: "13", interruptedActor: "orchestrator", interruptedItemId: null,
    interruptedTaskId: null, interruptedCorrelationId: scope.turnId, interruptedCausationId: null,
    interruptedKey: "agent-command:contact@example.test:turn-interrupted", interruptedPayload,
  }
}
function fixture(rows: unknown[] = [witness()], rowCount = 1) {
  const query = vi.fn().mockResolvedValueOnce({ rows }).mockResolvedValueOnce({ rows: rowCount ? [{ id: "event" }] : [], rowCount })
  return { query, client: { query } as unknown as PoolClient }
}

describe("reviewed submission stop proof", () => {
  it("records the exact user Stop with production-redacted payloads, once", async () => {
    const test = fixture()
    expect(witness().eventPayload).toMatchObject({ clientMessageId: "[REDACTED_EMAIL]", inputId, source: "user" })
    expect(witness().interruptedPayload).toEqual({ turnId: "[REDACTED]", reason: "command_interrupt" })
    await expect(recordReviewedApplicationSubmitStop(test.client, scope, "source_1")).resolves.toBe(true)
    const [readSql, readParams] = test.query.mock.calls[0]!
    expect(readSql).toContain(`turn."status"='interrupted'`)
    expect(readParams).toEqual([scope.userId, scope.sessionId, scope.fillTurnId])
    const [insertSql, values] = test.query.mock.calls[1]!
    expect(insertSql).toContain("submission_execution_settled")
    expect(insertSql).toContain("submission_evidence_recorded")
    expect(insertSql).toContain(`"data"->>'approvalId' IS NULL`)
    expect(values.slice(3)).toEqual([scope.approvalId, scope.workerTaskId, scope.executionId])
    expect(JSON.parse(values[2])).toEqual({ schemaVersion: "agent-harness.reviewed-submission-stop.v1", outcome: "never_granted",
      userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
      jobId: scope.jobId, approvalId: scope.approvalId, constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId,
      executionId: scope.executionId, sourceTurnId: "source_1", stopInputId: inputId,
      stopAcceptedEventId: "event_accepted", stopInterruptedEventId: "event_stopped" })
  })
  it.each([
    ["foreign owner", { inputUserId: "other" }], ["foreign Session", { inputSessionId: "other" }],
    ["foreign Turn", { inputTurnId: "other" }], ["automation", { eventActor: "system" }],
    ["wrong accepted sequence", { acceptedSequence: "11" }], ["wrong Stop sequence", { interruptedSequence: "12" }],
    ["wrong command", { interruptedKey: "other" }], ["wrong event task", { eventTaskId: "other" }],
    ["additional payload", { interruptedPayload: { turnId: "[REDACTED]", reason: "command_interrupt", extra: true } }],
    ["unredacted false identity", { interruptedPayload: { turnId: "other", reason: "command_interrupt" } }],
  ])("fails closed for %s", async (_name, change) => {
    const test = fixture([{ ...witness(), ...change }])
    await expect(recordReviewedApplicationSubmitStop(test.client, scope, "source_1")).resolves.toBe(false)
    expect(test.query).toHaveBeenCalledOnce()
  })
  it.each([["missing", []], ["ambiguous", [witness(), witness()]]] as const)("refuses %s Stop witnesses", async (_name, rows) => {
    const test = fixture([...rows])
    await expect(recordReviewedApplicationSubmitStop(test.client, scope, "source_1")).resolves.toBe(false)
    expect(test.query).toHaveBeenCalledOnce()
  })
  it("rejects an existing receipt or conflicting terminal result", async () => {
    const test = fixture([witness()], 0)
    await expect(recordReviewedApplicationSubmitStop(test.client, scope, "source_1")).resolves.toBe(false)
  })
  it("propagates database failures and rejects a foreign Fill before reading", async () => {
    const test = fixture()
    await expect(recordReviewedApplicationSubmitStop(test.client, { ...scope, fillTurnId: "foreign" }, "source_1")).resolves.toBe(false)
    expect(test.query).not.toHaveBeenCalled()
    test.query.mockReset().mockRejectedValueOnce(new Error("unavailable"))
    await expect(recordReviewedApplicationSubmitStop(test.client, scope, "source_1")).rejects.toThrow("unavailable")
  })
})
