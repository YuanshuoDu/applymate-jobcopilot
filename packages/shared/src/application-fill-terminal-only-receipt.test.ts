import { describe, expect, it } from "vitest"
import {
  APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA,
  applicationFillTerminalOnlyReceiptIdentity,
  parseApplicationFillTerminalOnlyReceiptRow,
} from "./application-fill-terminal-only-receipt.js"

const payload = {
  schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA,
  userId: "owner", sessionId: "session", fillTurnId: "fill", rootTaskId: "root", applicationTaskId: "application",
  jobId: "job", approvalId: "application-fill:application:fill", fillerTaskId: "filler", fillerAttemptCount: 1,
  priorLeaseVersion: 1, constraintHash: "a".repeat(64), approvedTurnRevision: 7, decisionEventId: "decision", wakeEventId: "wake",
  wakeOutboxId: "wake-outbox", dispatchId: "dispatch", dispatchGeneration: 0,
}
const row = { ...applicationFillTerminalOnlyReceiptIdentity(payload), payload }

describe("private completion-only Fill outbox receipt", () => {
  it("binds the private receipt to one Session and original Fill", () => {
    const parsed = parseApplicationFillTerminalOnlyReceiptRow(JSON.parse(JSON.stringify(row)))
    expect(parsed).toEqual(payload)
    expect(Object.isFrozen(parsed)).toBe(true)
    expect(row.idempotencyKey).toBe("reviewed-fill-terminal-only:fill")
  })

  it.each([{ id: "another" }, { topic: "agent.turn.dispatch" }, { aggregateId: "another" }, { idempotencyKey: "another" },
    { extra: true }])("rejects a different physical receipt %#", change => {
    expect(parseApplicationFillTerminalOnlyReceiptRow({ ...row, ...change })).toBeNull()
  })

  it.each([{ schemaVersion: "other" }, { userId: "owner\n" }, { approvalId: "another" }, { priorLeaseVersion: 2_147_483_647 },
    { approvedTurnRevision: "7" }, { approvedTurnRevision: 2_147_483_646 }, { dispatchGeneration: -1 }, { fillerAttemptCount: 0 },
    { decisionEventId: "wake" }, { wakeOutboxId: "dispatch" }, { constraintHash: "b" }, { submitIntent: true }])(
    "rejects inexact authority or an unrepresentable transition %#",
    change => expect(parseApplicationFillTerminalOnlyReceiptRow({ ...row, payload: { ...payload, ...change } })).toBeNull(),
  )

  it("rejects getters without reading them", () => {
    const getter = Object.defineProperty({ ...payload }, "constraintHash", { get: () => { throw new Error("unsafe getter") } })
    expect(parseApplicationFillTerminalOnlyReceiptRow({ ...row, payload: getter })).toBeNull()
  })
})
