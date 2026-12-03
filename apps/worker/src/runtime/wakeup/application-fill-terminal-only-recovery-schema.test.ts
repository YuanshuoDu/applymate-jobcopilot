import { describe, expect, it } from "vitest"
import {
  APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA,
  APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC,
  applicationFillTerminalOnlyRecoveryKey,
  applicationFillTerminalOnlyRecoveryRowIdentity,
  parseApplicationFillTerminalOnlyRecoveryRow,
  type ApplicationFillTerminalOnlyRecovery,
} from "./application-fill-terminal-only-recovery-schema.js"

const recovery: ApplicationFillTerminalOnlyRecovery = {
  schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA, state: "armed", userId: "user", sessionId: "session",
  fillTurnId: "fill", rootTaskId: "root", receiptId: "receipt", receiptDigest: "a".repeat(64),
  applicationTaskId: "application", approvalId: "approval", wakeEventId: "wake", wakeOutboxId: "wake-outbox",
  dispatchId: "dispatch", dispatchOwnerId: "wakeup:wake", dispatchGeneration: 3, leaseOwnerId: null,
  turnLeaseVersion: 4, turnRevision: 12, recoveredLeaseVersion: null, recoveredTurnRevision: null,
}
const identity = applicationFillTerminalOnlyRecoveryRowIdentity(recovery)
const row = { ...identity, payload: recovery }

describe("terminal-only Fill recovery companion schema", () => {
  it("uses its deterministic private outbox identity and accepts the closed armed record", () => {
    expect(applicationFillTerminalOnlyRecoveryKey("fill")).toBe("reviewed-fill-terminal-only-recovery:fill")
    expect(identity).toEqual({ id: "agent-reviewed-fill-terminal-only-recovery:fill",
      topic: APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC, aggregateId: "session",
      idempotencyKey: "reviewed-fill-terminal-only-recovery:fill" })
    expect(parseApplicationFillTerminalOnlyRecoveryRow(row)).toEqual(recovery)
  })

  it("rejects extra fields, foreign row identity, and malformed terminal lease states", () => {
    expect(parseApplicationFillTerminalOnlyRecoveryRow({ ...row, payload: { ...recovery, extra: true } })).toBeNull()
    expect(parseApplicationFillTerminalOnlyRecoveryRow({ ...row, topic: "agent.public" })).toBeNull()
    expect(parseApplicationFillTerminalOnlyRecoveryRow({ ...row, payload: { ...recovery, state: "claimed" } })).toBeNull()
    expect(parseApplicationFillTerminalOnlyRecoveryRow({ ...row, payload: { ...recovery, state: "recovery_pending",
      leaseOwnerId: "worker", recoveredLeaseVersion: 6, recoveredTurnRevision: 13 } })).toBeNull()
  })
})
