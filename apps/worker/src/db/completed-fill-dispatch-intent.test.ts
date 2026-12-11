import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import type { SubmitOutboxIntent } from "../queue/application-submit-outbox-terminal-recovery.js"
import { COMPLETED_FILL_DISPATCH_TOPIC, lockCompletedFillPrivateSource, matchesCompletedFillPrivateOutbox } from "./completed-fill-dispatch-intent.js"

const identity = {
  applicationTaskId: "task", userId: "user", jobId: "job", sessionId: "session", fillTurnId: "fill",
  receiptId: "approval", constraintHash: "a".repeat(64),
}
const digest = createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.receiptId])).digest("hex")
const intent: SubmitOutboxIntent = {
  ...identity, workerTaskId: `apply-submit-${digest}`,
  submitPayload: { ...identity, operation: "submit", applyUrl: "https://jobs.example/apply", personaId: "server-side", resumePath: "" },
}
const row = {
  id: `application-submit-outbox-${digest}`, topic: COMPLETED_FILL_DISPATCH_TOPIC, aggregateId: identity.sessionId,
  idempotencyKey: `application-submit:${digest}`, payload: { ...identity, workerTaskId: intent.workerTaskId, submitPayload: intent.submitPayload },
}
const scope: ApplicationSubmissionStartScope = { applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
  sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, turnId: identity.fillTurnId, approvalId: identity.receiptId,
  constraintHash: identity.constraintHash, workerTaskId: intent.workerTaskId, executionId: "execution" }
const lockedSource = {
  id: `application-submit-outbox-${digest}`, topic: COMPLETED_FILL_DISPATCH_TOPIC, aggregateId: identity.sessionId,
  idempotencyKey: `application-submit:${digest}`, userId: identity.userId, sessionId: identity.sessionId,
  fillTurnId: identity.fillTurnId, applicationTaskId: identity.applicationTaskId, jobId: identity.jobId,
  receiptId: identity.receiptId, constraintHash: identity.constraintHash, workerTaskId: intent.workerTaskId,
  publishedAt: new Date("2026-01-01T00:00:00Z"), attemptCount: 1,
}

describe("completed Fill private dispatch outbox", () => {
  it("matches the exact private row and the current Job URL", () => {
    expect(matchesCompletedFillPrivateOutbox(row, intent, intent.submitPayload.applyUrl)).toBe(true)
  })

  it.each([
    [{ ...row, topic: "application.submit.dispatch" }, intent.submitPayload.applyUrl],
    [row, "https://jobs.example/changed"],
    [{ ...row, payload: { ...row.payload, userId: "foreign" } }, intent.submitPayload.applyUrl],
    [{ ...row, payload: { ...row.payload, extra: true } }, intent.submitPayload.applyUrl],
    [{ ...row, payload: { ...row.payload, submitPayload: { ...intent.submitPayload, dryRun: true } } }, intent.submitPayload.applyUrl],
    [row, "http://jobs.example/apply"],
  ])("rejects topic, identity, payload or destination drift", (changed, currentUrl) => {
    expect(matchesCompletedFillPrivateOutbox(changed, intent, currentUrl)).toBe(false)
  })

  it("locks the private identity through the bounded security-definer reader without selecting payload", async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1, rows: [lockedSource] })
    await expect(lockCompletedFillPrivateSource({ query } as unknown as PoolClient, scope)).resolves.toBe(true)
    expect(query).toHaveBeenCalledWith(expect.stringContaining("completed_fill_execution_private_source_lock_v1"), [
      lockedSource.id, identity.userId,
    ])
    expect(query.mock.calls[0]?.[0]).not.toMatch(/FROM\s+"agent_outbox"/i)
  })

  it.each([
    { ...lockedSource, userId: "other" }, { ...lockedSource, topic: "application.submit.dispatch" },
    { ...lockedSource, publishedAt: null, attemptCount: 1 }, { ...lockedSource, workerTaskId: "other" },
  ])("fails closed for a mismatched bounded source row", async changed => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1, rows: [changed] })
    await expect(lockCompletedFillPrivateSource({ query } as unknown as PoolClient, scope)).resolves.toBe(false)
  })

  it("rejects missing or duplicate rows and query failures", async () => {
    const query = vi.fn().mockResolvedValueOnce({ rowCount: 0, rows: [] }).mockResolvedValueOnce({ rowCount: 2, rows: [lockedSource, lockedSource] })
    await expect(lockCompletedFillPrivateSource({ query } as unknown as PoolClient, scope)).resolves.toBe(false)
    await expect(lockCompletedFillPrivateSource({ query } as unknown as PoolClient, scope)).resolves.toBe(false)
    query.mockRejectedValueOnce(new Error("fixture"))
    await expect(lockCompletedFillPrivateSource({ query } as unknown as PoolClient, scope)).resolves.toBe(false)
  })
})
