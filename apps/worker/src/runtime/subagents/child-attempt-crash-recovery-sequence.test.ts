import { describe, expect, it } from "vitest"
import { classifyChildAttemptCrashRecoverySequence,
  type ChildAttemptSequenceExpectation } from "./child-attempt-crash-recovery-sequence.js"

const VERSION = "agent-harness.v2.child-attempt-recovery-sequence.v1"
const identity = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", taskId: "task-1",
  taskAttempt: 2, leaseOwnerId: "worker-2", stepId: "step-1", stepAttempt: 3, turnLeaseVersion: 7 }
const route1 = { attemptId: "route-1", provider: "minimax", model: "m3" }
const route2 = { attemptId: "route-2", provider: "anthropic", model: "sonnet" }
type Spec = string | Readonly<{ kind: string; route?: unknown; proof?: string; outcome?: unknown; settlementAck?: unknown; settlement?: unknown }>
const e = (kind: string, route?: unknown, extra: Record<string, unknown> = {}) => ({ kind, ...(route ? { route } : {}), ...extra })
function proof(specs: readonly Spec[], entryIdentity = identity) {
  const entries = specs.map((spec, index) => {
    const item = typeof spec === "string" ? { kind: spec } : spec
    return { schemaVersion: VERSION, identity: entryIdentity, sequence: index + 1, ...item }
  })
  return { schemaVersion: VERSION, identity, throughSequence: entries.length, entries }
}
function expectation(overrides: Partial<ChildAttemptSequenceExpectation> = {}): ChildAttemptSequenceExpectation {
  return { identity, checkpointState: "pre_provider", webStartAck: "not_requested", providerInvocation: "not_authorized",
    model: { started: 0, completed: 0, failed: 0, effects: 0, state: "none" },
    usage: { started: 0, settled: 0, state: "none", ack: "none" },
    budget: { reservations: 0, releases: 0, settlements: 0, state: "none" }, finishAck: "none", finishReadbackCount: 0, ...overrides }
}
function safeLocalPreflight() {
  return proof(["checkpoint_pre_provider", "model_started", "budget_reserved",
    e("preflight_rejected", route1), "budget_released", "model_failed"])
}
function safePreflightExpectation(overrides: Partial<ChildAttemptSequenceExpectation> = {}) {
  return expectation({ model: { started: 1, completed: 0, failed: 1, effects: 0, state: "closed" },
    budget: { reservations: 1, releases: 1, settlements: 0, state: "prestart_released" }, ...overrides })
}
function validProviderTerminal() {
  const sequence = proof(["checkpoint_pre_provider", "model_started", "budget_reserved", e("web_authorized", route1),
    e("web_start_accepted", route1), e("provider_may_have_started", route1), "checkpoint_provider_may_have_started",
    e("usage_settled", route1, { outcome: "success", settlementAck: "settled" }), "budget_consumed", "model_completed",
    "finish_attempted", "finish_ack_unknown", "finish_committed", "checkpoint_terminal"])
  return { sequence, expected: expectation({ checkpointState: "terminal", webStartAck: "accepted", providerInvocation: "may_have_started",
    model: { started: 1, completed: 1, failed: 0, effects: 0, state: "closed" }, usage: { started: 1, settled: 1, state: "complete", ack: "settled" },
    budget: { reservations: 1, releases: 0, settlements: 1, state: "settled" }, finishAck: "unknown", finishReadbackCount: 1 }) }
}
function validBudgetUnknown() {
  const sequence = proof(["checkpoint_pre_provider", "model_started", "budget_reserved",
    e("budget_settlement_unknown", undefined, { settlement: "released" }), "model_failed"])
  const expected = expectation({ model: { started: 1, completed: 0, failed: 1, effects: 0, state: "closed" },
    budget: { reservations: 1, releases: 0, settlements: 0, state: "unknown" } })
  return { sequence, expected }
}
function replaceEntryField(sequence: ReturnType<typeof proof>, kind: string, field: string, value: unknown) {
  const entries = sequence.entries.map(entry => entry.kind === kind ? { ...entry, [field]: value } : entry)
  return { ...sequence, entries }
}

describe("child attempt recovery sequence", () => {
  it("allows retry after exact no-provider capability proof", () => {
    const result = classifyChildAttemptCrashRecoverySequence(proof(["checkpoint_pre_provider", "provider_capability_absent"]), expectation({
      model: { started: 0, completed: 0, failed: 0, effects: 0, state: "none" },
    }))
    expect(result).toMatchObject({ valid: true, retryCandidate: true, providerMayHaveStarted: false, accountingHoldRequired: false })
  })

  it("rejects a consistently matching Root identity at the direct sequence boundary", () => {
    const rootIdentity = { ...identity, taskId: identity.rootTaskId }
    const value = { ...proof(["checkpoint_pre_provider", "provider_capability_absent"], rootIdentity), identity: rootIdentity }
    const result = classifyChildAttemptCrashRecoverySequence(value, expectation({ identity: rootIdentity }))
    expect(result).toMatchObject({ valid: false, retryCandidate: false, accountingHoldRequired: true })
  })

  it.each(["unknown", "conflict", "mixed"] as const)("rejects zero-count model evidence in %s state", state => {
    const result = classifyChildAttemptCrashRecoverySequence(proof(["checkpoint_pre_provider", "provider_capability_absent"]), expectation({
      model: { started: 0, completed: 0, failed: 0, effects: 0, state },
    }))
    expect(result).toMatchObject({ valid: false, retryCandidate: false, accountingHoldRequired: true })
  })

  it.each(["unknown", "conflict", "mixed"] as const)("holds zero-row usage evidence in %s state", state => {
    const result = classifyChildAttemptCrashRecoverySequence(proof(["checkpoint_pre_provider", "provider_capability_absent"]), expectation({
      usage: { started: 0, settled: 0, state, ack: "none" },
    }))
    expect(result).toMatchObject({ valid: true, retryCandidate: false, providerMayHaveStarted: true, accountingHoldRequired: true })
  })

  it("rejects a none usage state paired with a mixed settlement ACK", () => {
    const result = classifyChildAttemptCrashRecoverySequence(proof(["checkpoint_pre_provider", "provider_capability_absent"]), expectation({
      usage: { started: 0, settled: 0, state: "none", ack: "mixed" },
    }))
    expect(result).toMatchObject({ valid: false, retryCandidate: false, accountingHoldRequired: true })
  })

  it("does not infer retry from a local preflight rejection and Tree budget release", () => {
    expect(classifyChildAttemptCrashRecoverySequence(safeLocalPreflight(), safePreflightExpectation()))
      .toMatchObject({ valid: true, retryCandidate: false, providerMayHaveStarted: false, accountingHoldRequired: false })
  })

  it("does not allow a new route after an unproven local preflight rejection", () => {
    const sequence = proof(["checkpoint_pre_provider", "model_started", "budget_reserved", e("preflight_rejected", route1),
      e("web_authorized", route2)])
    expect(classifyChildAttemptCrashRecoverySequence(sequence, expectation({
      model: { started: 1, completed: 0, failed: 0, effects: 0, state: "incomplete" },
      budget: { reservations: 1, releases: 0, settlements: 0, state: "held" },
    }))).toMatchObject({ valid: false, retryCandidate: false, accountingHoldRequired: true })
  })

  it("allows retry after a Web start rejection only after Web and Tree reservations are released", () => {
    const sequence = proof(["checkpoint_pre_provider", "model_started", "budget_reserved", e("web_authorized", route1),
      e("web_start_rejected", route1), e("web_reservation_released", route1), "budget_released", "model_failed"])
    expect(classifyChildAttemptCrashRecoverySequence(sequence, safePreflightExpectation({ webStartAck: "rejected",
      model: { started: 1, completed: 0, failed: 1, effects: 0, state: "closed" } })))
      .toMatchObject({ valid: true, retryCandidate: true, providerMayHaveStarted: false, accountingHoldRequired: false })
  })

  it("keeps exact production order for provider, usage, budget, model, and finish", () => {
    const { sequence, expected } = validProviderTerminal()
    expect(classifyChildAttemptCrashRecoverySequence(sequence, expected))
      .toMatchObject({ valid: true, retryCandidate: false, providerMayHaveStarted: true, accountingHoldRequired: false })
  })

  it("rejects non-string usage outcome and settlement ACK in actual sequence entries", () => {
    const { sequence, expected } = validProviderTerminal()
    expect(classifyChildAttemptCrashRecoverySequence(sequence, expected).valid).toBe(true)
    const invalidDecision = { valid: false, retryCandidate: false, providerMayHaveStarted: true, accountingHoldRequired: true }
    for (const [field, values] of [
      ["outcome", [["success"], 1, null]],
      ["settlementAck", [["settled"], {}, null]],
    ] as const) {
      for (const value of values) {
        expect(classifyChildAttemptCrashRecoverySequence(
          replaceEntryField(sequence, "usage_settled", field, value), expected,
        )).toEqual(invalidDecision)
      }
    }
  })

  it("rejects non-string budget settlement in an actual unknown-settlement sequence entry", () => {
    const { sequence, expected } = validBudgetUnknown()
    expect(classifyChildAttemptCrashRecoverySequence(sequence, expected))
      .toMatchObject({ valid: true, retryCandidate: false, providerMayHaveStarted: false, accountingHoldRequired: true })
    for (const value of [["released"], 1, null]) {
      expect(classifyChildAttemptCrashRecoverySequence(
        replaceEntryField(sequence, "budget_settlement_unknown", "settlement", value), expected,
      )).toEqual({ valid: false, retryCandidate: false, providerMayHaveStarted: true, accountingHoldRequired: true })
    }
  })

  it("accepts a settled provider error followed by a separately identified successful fallback route", () => {
    const sequence = proof(["checkpoint_pre_provider", "model_started", "budget_reserved", e("web_authorized", route1),
      e("web_start_accepted", route1), e("provider_may_have_started", route1), "checkpoint_provider_may_have_started",
      e("usage_settled", route1, { outcome: "error", settlementAck: "settled" }), e("web_authorized", route2),
      e("web_start_accepted", route2), e("provider_may_have_started", route2),
      e("usage_settled", route2, { outcome: "success", settlementAck: "settled" }), "budget_consumed", "model_completed",
      "finish_attempted", "finish_ack_confirmed", "finish_committed", "checkpoint_terminal"])
    expect(classifyChildAttemptCrashRecoverySequence(sequence, expectation({ checkpointState: "terminal", webStartAck: "accepted",
      providerInvocation: "may_have_started", model: { started: 1, completed: 1, failed: 0, effects: 0, state: "closed" },
      usage: { started: 2, settled: 2, state: "complete", ack: "settled" },
      budget: { reservations: 1, releases: 0, settlements: 1, state: "settled" }, finishAck: "confirmed", finishReadbackCount: 1 })))
      .toMatchObject({ valid: true, retryCandidate: false, accountingHoldRequired: false })
  })

  it("holds a started reservation if its Web authorization is released with unknown ACK", () => {
    const sequence = proof(["checkpoint_pre_provider", "model_started", "budget_reserved", e("web_authorized", route1),
      e("web_reservation_release_unknown", route1)])
    expect(classifyChildAttemptCrashRecoverySequence(sequence, expectation({ model: { started: 1, completed: 0, failed: 0, effects: 0, state: "incomplete" },
      budget: { reservations: 1, releases: 0, settlements: 0, state: "held" } })))
      .toMatchObject({ valid: true, retryCandidate: false, accountingHoldRequired: true })
  })

  it("holds Web start and usage receipt ACK ambiguity even with an exact terminal result", () => {
    const sequence = proof(["checkpoint_pre_provider", "model_started", "budget_reserved", e("web_authorized", route1),
      e("web_start_accepted", route1), e("provider_receipt_unknown", route1), "checkpoint_provider_may_have_started",
      "model_failed", "finish_attempted", "finish_ack_unknown", "finish_committed", "checkpoint_terminal"])
    const expected = expectation({ checkpointState: "terminal", webStartAck: "accepted", providerInvocation: "not_authorized",
      model: { started: 1, completed: 0, failed: 1, effects: 0, state: "closed" },
      budget: { reservations: 1, releases: 0, settlements: 0, state: "held" }, finishAck: "unknown", finishReadbackCount: 1 })
    expect(classifyChildAttemptCrashRecoverySequence(sequence, expected))
      .toMatchObject({ valid: true, retryCandidate: false, providerMayHaveStarted: true, accountingHoldRequired: true })
  })

  it("rejects a Web rejected-start followed by a provider receipt and late budget reserve", () => {
    const sequence = proof(["checkpoint_pre_provider", "model_started", e("web_authorized", route1), e("web_start_rejected", route1),
      e("provider_may_have_started", route1), e("usage_settled", route1, { outcome: "success", settlementAck: "settled" }),
      "budget_reserved", "budget_consumed", "model_completed", "finish_attempted", "finish_ack_unknown", "finish_committed", "checkpoint_terminal"])
    const result = classifyChildAttemptCrashRecoverySequence(sequence, expectation({ checkpointState: "terminal", webStartAck: "rejected",
      providerInvocation: "may_have_started", model: { started: 1, completed: 1, failed: 0, effects: 0, state: "closed" },
      usage: { started: 1, settled: 1, state: "complete", ack: "settled" },
      budget: { reservations: 1, releases: 0, settlements: 1, state: "settled" }, finishAck: "unknown", finishReadbackCount: 1 }))
    expect(result).toMatchObject({ valid: false, retryCandidate: false, accountingHoldRequired: true })
  })

  it.each([
    ["missing proof", null], ["missing entries", proof([])],
    ["same owner but old leaseVersion", proof(["checkpoint_pre_provider", "provider_capability_absent"], { ...identity, turnLeaseVersion: 6 })],
    ["mixed schema", { ...proof(["checkpoint_pre_provider", "provider_capability_absent"]), entries: [
      { schemaVersion: "legacy", identity, sequence: 1, kind: "checkpoint_pre_provider" },
      { schemaVersion: VERSION, identity, sequence: 2, kind: "provider_capability_absent" },
    ] }],
    ["gapped sequence", { ...proof(["checkpoint_pre_provider", "provider_capability_absent"]), throughSequence: 3 }],
    ["late Web reservation before Tree budget", proof(["checkpoint_pre_provider", "model_started", e("web_authorized", route1), "budget_reserved"])],
    ["provider receipt before Web accepted", proof(["checkpoint_pre_provider", "model_started", "budget_reserved", e("web_authorized", route1), e("provider_may_have_started", route1)])],
    ["usage settles before provider receipt", proof(["checkpoint_pre_provider", "model_started", "budget_reserved", e("web_authorized", route1), e("web_start_accepted", route1),
      e("usage_settled", route1, { outcome: "success", settlementAck: "settled" })])],
  ])("fails closed for %s", (_label, value) => {
    expect(classifyChildAttemptCrashRecoverySequence(value, expectation()).valid).toBe(false)
  })

  it("requires exact route identity across authorization, provider receipt, and settlement", () => {
    const sequence = proof(["checkpoint_pre_provider", "model_started", "budget_reserved", e("web_authorized", route1),
      e("web_start_accepted", route1), e("provider_may_have_started", route1), e("usage_settled", { ...route1, model: "wrong" },
        { outcome: "success", settlementAck: "settled" })])
    expect(classifyChildAttemptCrashRecoverySequence(sequence, expectation({ webStartAck: "accepted", providerInvocation: "may_have_started",
      model: { started: 1, completed: 0, failed: 0, effects: 0, state: "incomplete" }, usage: { started: 1, settled: 1, state: "complete", ack: "settled" },
      budget: { reservations: 1, releases: 0, settlements: 0, state: "held" } })).valid).toBe(false)
  })

  it("keeps the finish ACK, commit readback, and terminal checkpoint in order", () => {
    const { sequence, expected } = validProviderTerminal()
    const entries = sequence.entries.slice()
    const index = entries.findIndex(entry => entry.kind === "finish_committed")
    ;[entries[index], entries[index + 1]] = [entries[index + 1]!, entries[index]!]
    expect(classifyChildAttemptCrashRecoverySequence({ ...sequence, entries }, expected).valid).toBe(false)
  })
})
