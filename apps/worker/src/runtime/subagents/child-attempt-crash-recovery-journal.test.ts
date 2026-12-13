import { describe, expect, it } from "vitest"
import { projectUntrustedChildAttemptCrashRecoveryJournal } from "./child-attempt-crash-recovery-journal.js"

const journalVersion = "agent-harness.v2.child-attempt-recovery.v1"
const sequenceVersion = "agent-harness.v2.child-attempt-recovery-sequence.v1"
const identity = {
  userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", taskId: "child-a",
  taskAttempt: 2, leaseOwnerId: "child-worker-2", stepId: "step-a", stepAttempt: 1, turnLeaseVersion: 4,
  modelStartedEventId: "event-model-started-a",
}
const parent = { id: "journal-a", schemaVersion: journalVersion, throughSequence: 1, ...identity }
const header = (throughSequence: number) => ({ ...parent, throughSequence })

function raw(sequence: number | string, kind: string, extra: Record<string, unknown> = {}) {
  return {
    journalId: parent.id, sequence, schemaVersion: sequenceVersion, kind,
    routeAttemptId: null, provider: null, model: null, webOperationId: null, outcome: null,
    settlementAck: null, settlement: null, terminalStatus: null, resultDigest: null, ...extra,
  }
}

describe("untrusted child attempt recovery journal projection", () => {
  it("projects one exact identity and a dense pre-provider sequence without authorizing recovery", () => {
    const result = projectUntrustedChildAttemptCrashRecoveryJournal([header(2)], [
      raw(1, "checkpoint_pre_provider"), raw("2", "model_started"),
    ], identity)

    expect(result).not.toBeNull()
    expect(result?.identity).toEqual({
      userId: identity.userId, sessionId: identity.sessionId, turnId: identity.turnId, rootTaskId: identity.rootTaskId,
      taskId: identity.taskId, taskAttempt: identity.taskAttempt, leaseOwnerId: identity.leaseOwnerId,
      stepId: identity.stepId, stepAttempt: identity.stepAttempt, turnLeaseVersion: identity.turnLeaseVersion,
    })
    expect(result?.modelStartedEventId).toBe(identity.modelStartedEventId)
    expect(result?.sequenceProof.entries.map(entry => entry.sequence)).toEqual([1, 2])
    expect(result?.sequenceProof.throughSequence).toBe(2)
  })

  it("rejects a consistently matching Root identity as child evidence", () => {
    const rootIdentity = { ...identity, taskId: identity.rootTaskId }
    const rootHeader = { ...parent, ...rootIdentity }

    expect(projectUntrustedChildAttemptCrashRecoveryJournal([rootHeader], [raw(1, "checkpoint_pre_provider")], rootIdentity)).toBeNull()
  })

  it.each([
    ["duplicate parent", [parent, parent], [raw(1, "checkpoint_pre_provider")]],
    ["missing entries", [parent], []],
    ["duplicate sequence", [header(2)], [raw(1, "checkpoint_pre_provider"), raw(1, "model_started")]],
    ["gapped sequence", [header(2)], [raw(1, "checkpoint_pre_provider"), raw(3, "model_started")]],
    ["out of order", [header(2)], [raw(2, "checkpoint_pre_provider"), raw(1, "model_started")]],
    ["foreign journal", [parent], [{ ...raw(1, "checkpoint_pre_provider"), journalId: "journal-other" }]],
    ["unlisted record field", [parent], [{ ...raw(1, "checkpoint_pre_provider"), prompt: "must not be stored" }]],
    ["malformed route receipt", [parent], [raw(1, "web_authorized", { routeAttemptId: "route-1", provider: "p", model: "m" })]],
  ])("rejects %s", (_label, parents, records) => {
    expect(projectUntrustedChildAttemptCrashRecoveryJournal(parents, records, identity)).toBeNull()
  })

  it("rejects a dense prefix that does not reach the persisted header watermark", () => {
    expect(projectUntrustedChildAttemptCrashRecoveryJournal([header(2)], [raw(1, "checkpoint_pre_provider")], identity)).toBeNull()
  })

  it("rejects sparse record arrays", () => {
    const records = new Array(2) as unknown[]
    records[0] = raw(1, "checkpoint_pre_provider")
    expect(projectUntrustedChildAttemptCrashRecoveryJournal([header(2)], records, identity)).toBeNull()
  })

  it.each([
    ["task attempt", { ...identity, taskAttempt: 1 }],
    ["child lease owner", { ...identity, leaseOwnerId: "old-worker" }],
    ["Turn lease version", { ...identity, turnLeaseVersion: 3 }],
    ["model.started event", { ...identity, modelStartedEventId: "old-event" }],
  ])("rejects a stale %s", (_label, expected) => {
    expect(projectUntrustedChildAttemptCrashRecoveryJournal([parent], [raw(1, "checkpoint_pre_provider")], expected)).toBeNull()
  })

  it("keeps route and finish evidence closed and labels terminal data as a candidate", () => {
    const result = projectUntrustedChildAttemptCrashRecoveryJournal([header(2)], [
      raw(1, "web_authorized", { routeAttemptId: "route-1", provider: "minimax", model: "M3", webOperationId: "usage-op-a" }),
      raw(2, "finish_committed", { terminalStatus: "completed", resultDigest: "a".repeat(64) }),
    ], identity)

    expect(result?.sequenceProof.entries[0]).toMatchObject({
      kind: "web_authorized", route: { attemptId: "route-1", provider: "minimax", model: "M3" },
    })
    expect(result?.finishReceiptCandidates).toEqual([{
      schemaVersion: "agent-harness.v2.child-finish-readback.v1",
      identity: result?.identity, status: "completed", resultDigest: "a".repeat(64),
    }])
  })

  it("projects only string usage and budget settlement observations", () => {
    const result = projectUntrustedChildAttemptCrashRecoveryJournal([header(2)], [
      raw(1, "usage_settled", { routeAttemptId: "route-1", provider: "minimax", model: "M3",
        outcome: "success", settlementAck: "settled" }),
      raw(2, "budget_settlement_unknown", { settlement: "released" }),
    ], identity)

    expect(result?.sequenceProof.entries).toMatchObject([
      { kind: "usage_settled", outcome: "success", settlementAck: "settled" },
      { kind: "budget_settlement_unknown", settlement: "released" },
    ])
  })

  it.each([
    ["outcome object", raw(1, "usage_settled", { routeAttemptId: "route-1", provider: "minimax", model: "M3",
      outcome: { toString: () => "success" }, settlementAck: "settled" })],
    ["outcome array", raw(1, "usage_settled", { routeAttemptId: "route-1", provider: "minimax", model: "M3",
      outcome: ["success"], settlementAck: "settled" })],
    ["settlementAck object", raw(1, "usage_settled", { routeAttemptId: "route-1", provider: "minimax", model: "M3",
      outcome: "success", settlementAck: { toString: () => "settled" } })],
    ["settlementAck array", raw(1, "usage_settled", { routeAttemptId: "route-1", provider: "minimax", model: "M3",
      outcome: "success", settlementAck: ["settled"] })],
    ["settlement object", raw(1, "budget_settlement_unknown", { settlement: { toString: () => "released" } })],
    ["settlement array", raw(1, "budget_settlement_unknown", { settlement: ["released"] })],
  ])("rejects non-string %s observations", (_label, record) => {
    expect(projectUntrustedChildAttemptCrashRecoveryJournal([header(1)], [record], identity)).toBeNull()
  })
})
