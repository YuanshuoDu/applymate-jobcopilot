import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import type { SubmitOutboxIntent } from "../queue/application-submit-outbox-terminal-recovery.js"
import { COMPLETED_FILL_DISPATCH_TOPIC, matchesCompletedFillPrivateOutbox } from "./completed-fill-dispatch-intent.js"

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
})
