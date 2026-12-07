import { describe, expect, it } from "vitest"
import * as recovery from "./child-attempt-crash-recovery.js"
import {
  CHILD_ATTEMPT_CRASH_RECOVERY_SCHEMA_VERSION as VERSION,
  analyzeChildAttemptCrashRecoveryEvidence,
  decideChildAttemptCrashRecovery,
  type ChildAttemptCrashRecoveryIdentity,
} from "./child-attempt-crash-recovery.js"

const FINISH_VERSION = "agent-harness.v2.child-finish-readback.v1"
const SEQUENCE_VERSION = "agent-harness.v2.child-attempt-recovery-sequence.v1"
const RESULT_DIGEST = "a".repeat(64)
const scope: ChildAttemptCrashRecoveryIdentity = {
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", taskId: "task-1",
  taskAttempt: 2, leaseOwnerId: "worker-2", stepId: "step-1", stepAttempt: 3,
  turnLeaseVersion: 7,
}

function checkpoint(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { schemaVersion: VERSION, identity: { ...scope }, state: "pre_provider", terminalStatus: null, resultDigest: null, ...overrides }
}

function readback(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { schemaVersion: FINISH_VERSION, identity: { ...scope }, status: "completed", resultDigest: RESULT_DIGEST,
    commitState: "committed", terminalReceiptCount: 1, ...overrides }
}

function evidence(): Record<string, unknown> {
  const value: Record<string, unknown> = {
    schemaVersion: VERSION, identity: { ...scope }, checkpoints: [checkpoint()],
    webStartAck: "not_requested", providerInvocation: "not_authorized",
    model: { schemaVersion: VERSION, started: 1, completed: 0, failed: 0, effects: 0, state: "incomplete" },
    usage: { schemaVersion: VERSION, started: 0, settled: 0, state: "none", ack: "none" },
    budget: { schemaVersion: VERSION, state: "prestart_released", reservations: 1, releases: 1, settlements: 0 },
    finishAck: "none", finishReadbacks: [],
  }
  value.sequenceProof = sequence(value)
  return value
}

function capabilityAbsentEvidence(): Record<string, unknown> {
  const value = evidence()
  value.model = { schemaVersion: VERSION, started: 0, completed: 0, failed: 0, effects: 0, state: "none" }
  value.budget = { schemaVersion: VERSION, state: "none", reservations: 0, releases: 0, settlements: 0 }
  value.sequenceProof = sequence(value)
  return value
}

function webStartRejectedEvidence(): Record<string, unknown> {
  const value = evidence()
  value.webStartAck = "rejected"
  value.model = { schemaVersion: VERSION, started: 1, completed: 0, failed: 1, effects: 0, state: "closed" }
  value.budget = { schemaVersion: VERSION, state: "prestart_released", reservations: 1, releases: 1, settlements: 0 }
  value.sequenceProof = sequence(value)
  return value
}

function sequence(value: Record<string, unknown>): Record<string, unknown> {
  const entries: { schemaVersion: string; identity: unknown; sequence: number; kind: string }[] = []
  const identity = value.identity ?? { ...scope }
  const add = (kind: string, extra: Record<string, unknown> = {}) => entries.push({ schemaVersion: SEQUENCE_VERSION, identity, sequence: entries.length + 1, kind, ...extra })
  const route = { attemptId: "route-1", provider: "minimax", model: "m3" }
  const checkpoints = value.checkpoints as Record<string, unknown>[]
  const checkpointState = String(checkpoints?.[0]?.state ?? "pre_provider")
  add("checkpoint_pre_provider")
  const model = value.model as Record<string, unknown>
  if (Number(model?.started ?? 0) > 0) add("model_started")
  const budget = value.budget as Record<string, unknown>
  if (Number(budget?.reservations ?? 0) > 0) add("budget_reserved")
  const ack = String(value.webStartAck)
  const usage = value.usage as Record<string, unknown>
  const hasProviderAttempt = value.providerInvocation === "may_have_started" || Number(usage?.started ?? 0) > 0
  if (hasProviderAttempt || ["accepted", "rejected", "unknown"].includes(ack)) {
    add("web_authorized", { route })
    if (["accepted", "rejected", "unknown"].includes(ack)) add(`web_start_${ack}`, { route })
    if (hasProviderAttempt) add("provider_may_have_started", { route })
    if (["provider_may_have_started", "terminal"].includes(checkpointState) && (hasProviderAttempt || ack === "accepted")) add("checkpoint_provider_may_have_started")
  } else if (model?.state === "incomplete" || model?.state === "closed") {
    add("preflight_rejected", { route })
  } else add("provider_capability_absent")
  if (ack === "rejected" && Number(budget?.releases ?? 0) > 0) add("web_reservation_released", { route })
  for (let i = 0; i < Number(usage?.settled ?? 0); i += 1) add("usage_settled", { route,
    outcome: i === 0 && value.providerInvocation === "may_have_started" ? "success" : "error",
    settlementAck: usage?.ack === "observed" ? "observed" : usage?.ack === "unknown" ? "unknown" : "settled" })
  if (Number(budget?.settlements ?? 0) > 0) add("budget_consumed")
  else if (Number(budget?.releases ?? 0) > 0) add("budget_released")
  for (let i = 0; i < Number(model?.completed ?? 0); i += 1) add("model_completed")
  for (let i = 0; i < Number(model?.failed ?? 0); i += 1) add("model_failed")
  for (let i = 0; i < Number(model?.effects ?? 0); i += 1) add("model_effect")
  const finishAck = String(value.finishAck)
  if (finishAck !== "none") {
    add("finish_attempted")
    add(`finish_ack_${finishAck}`)
  }
  const readbacks = value.finishReadbacks as unknown[]
  for (let i = 0; i < (readbacks?.length ?? 0); i += 1) add("finish_committed")
  if (checkpointState === "terminal") add("checkpoint_terminal")
  else if (checkpointState === "provider_may_have_started") add("checkpoint_provider_may_have_started")
  return { schemaVersion: SEQUENCE_VERSION, identity, throughSequence: entries.length, entries }
}

function analyzeProvidedSequence(value: Record<string, unknown>, expected: unknown = scope) {
  return analyzeChildAttemptCrashRecoveryEvidence(expected, value)
}

function analyze(value: Record<string, unknown>, expected: unknown = scope) {
  value.sequenceProof = sequence(value)
  return analyzeProvidedSequence(value, expected)
}

function setField(value: Record<string, unknown>, field: string, patch: Record<string, unknown>): void {
  const rows = value[field] as Record<string, unknown>[]
  value[field] = [{ ...rows[0], ...patch }]
}

function terminalEvidence(): Record<string, unknown> {
  const value = evidence()
  setField(value, "checkpoints", { state: "terminal", terminalStatus: "completed", resultDigest: RESULT_DIGEST })
  value.webStartAck = "accepted"
  value.providerInvocation = "may_have_started"
  value.model = { schemaVersion: VERSION, started: 1, completed: 1, failed: 0, effects: 0, state: "closed" }
  value.usage = { schemaVersion: VERSION, started: 1, settled: 1, state: "complete", ack: "settled" }
  value.budget = { schemaVersion: VERSION, state: "settled", reservations: 1, releases: 0, settlements: 1 }
  value.finishAck = "unknown"
  value.finishReadbacks = [readback()]
  return value
}

describe("child attempt crash recovery evidence decision", () => {
  it("classifies a capability-absence record as a structural retry candidate", () => {
    expect(analyze(capabilityAbsentEvidence())).toEqual({ outcome: "retry_candidate", reason: "exact_pre_provider" })
  })

  it("classifies a Web rejected-start plus exact releases as a structural retry candidate", () => {
    expect(analyze(webStartRejectedEvidence())).toEqual({ outcome: "retry_candidate", reason: "exact_pre_provider" })
  })

  it("rejects a consistently matching Root identity before retry evidence is considered", () => {
    const rootIdentity = { ...scope, taskId: scope.rootTaskId }
    const value = capabilityAbsentEvidence()
    value.identity = rootIdentity
    setField(value, "checkpoints", { identity: rootIdentity })

    const result = analyze(value, rootIdentity)
    expect(result).toMatchObject({ outcome: "hold", reason: "evidence_unavailable", retainBudgetHold: true })
    expect(result).not.toHaveProperty("resultDigest")
  })

  it("rejects a consistently matching Root identity before terminal evidence is considered", () => {
    const rootIdentity = { ...scope, taskId: scope.rootTaskId }
    const value = terminalEvidence()
    value.identity = rootIdentity
    setField(value, "checkpoints", { identity: rootIdentity })
    value.finishReadbacks = [readback({ identity: rootIdentity })]

    const result = analyze(value, rootIdentity)
    expect(result).toMatchObject({ outcome: "hold", reason: "evidence_unavailable", retainBudgetHold: true })
    expect(result).not.toHaveProperty("resultDigest")
  })

  it("never turns caller-constructible retry candidates into an executable decision", () => {
    expect(decideChildAttemptCrashRecovery(scope, capabilityAbsentEvidence()))
      .toMatchObject({ outcome: "hold", reason: "evidence_unavailable", retainBudgetHold: true })
    expect(decideChildAttemptCrashRecovery(scope, webStartRejectedEvidence()))
      .toMatchObject({ outcome: "hold", reason: "evidence_unavailable", retainBudgetHold: true })
  })

  it.each(["unknown", "conflict", "mixed"] as const)("holds zero-count model evidence in %s state", state => {
    const value = capabilityAbsentEvidence()
    value.model = { schemaVersion: VERSION, started: 0, completed: 0, failed: 0, effects: 0, state }
    expect(analyze(value)).toMatchObject({ outcome: "hold", retainBudgetHold: true })
    expect(decideChildAttemptCrashRecovery(scope, value)).toMatchObject({ outcome: "hold", retainBudgetHold: true })
  })

  it.each(["unknown", "conflict", "mixed"] as const)("holds zero-row usage evidence in %s state", state => {
    const value = capabilityAbsentEvidence()
    value.usage = { schemaVersion: VERSION, started: 0, settled: 0, state, ack: "none" }
    expect(analyze(value)).toMatchObject({ outcome: "hold", retainBudgetHold: true })
    expect(decideChildAttemptCrashRecovery(scope, value)).toMatchObject({ outcome: "hold", retainBudgetHold: true })
  })

  it.each([
    ["missing checkpoint", (value: Record<string, unknown>) => { value.checkpoints = [] }],
    ["duplicate checkpoint", (value: Record<string, unknown>) => { value.checkpoints = [checkpoint(), checkpoint()] }],
    ["old attempt", (value: Record<string, unknown>) => setField(value, "checkpoints", { identity: { ...scope, taskAttempt: 1 } })],
    ["wrong lease owner", (value: Record<string, unknown>) => setField(value, "checkpoints", { identity: { ...scope, leaseOwnerId: "worker-old" } })],
    ["wrong Step attempt", (value: Record<string, unknown>) => setField(value, "checkpoints", { identity: { ...scope, stepAttempt: 2 } })],
    ["unknown checkpoint version", (value: Record<string, unknown>) => setField(value, "checkpoints", { schemaVersion: "legacy" })],
    ["accepted Web start", (value: Record<string, unknown>) => { value.webStartAck = "accepted" }],
    ["unknown Web start ACK", (value: Record<string, unknown>) => { value.webStartAck = "unknown" }],
    ["provider may have started", (value: Record<string, unknown>) => { value.providerInvocation = "may_have_started" }],
    ["model side effect without completed model proof", (value: Record<string, unknown>) => { value.model = { schemaVersion: VERSION, started: 1, completed: 0, failed: 0, effects: 1, state: "incomplete" } }],
    ["unknown usage settlement", (value: Record<string, unknown>) => { value.usage = { schemaVersion: VERSION, started: 1, settled: 0, state: "unknown", ack: "unknown" } }],
    ["held budget", (value: Record<string, unknown>) => { value.budget = { schemaVersion: VERSION, state: "held", reservations: 1, releases: 0, settlements: 0 } }],
    ["finish already attempted", (value: Record<string, unknown>) => { value.finishAck = "unknown" }],
  ])("fails closed for %s", (_name, mutate) => {
    const value = evidence()
    mutate(value)
    expect(analyze(value).outcome).toBe("hold")
  })

  it("does not infer pre-provider safety from zero rows without the affirmative checkpoint", () => {
    const value = evidence()
    value.checkpoints = []
    value.model = { schemaVersion: VERSION, started: 0, completed: 0, failed: 0, effects: 0, state: "none" }
    expect(analyze(value)).toMatchObject({ outcome: "hold", retainBudgetHold: true })
  })

  it("rejects mixed outer evidence versions without a legacy fallback", () => {
    const value = evidence()
    value.usage = { schemaVersion: "agent-harness.v1", started: 0, settled: 0, state: "none", ack: "none" }
    expect(analyze(value).outcome).toBe("hold")
  })

  it("rejects a snapshot identity that differs from the exact current child lease", () => {
    const value = evidence()
    value.identity = { ...scope, leaseOwnerId: "different-worker" }
    expect(analyze(value)).toMatchObject({ outcome: "hold", reason: "identity_mismatch" })
  })

  it("rejects the same owner and task under a different Turn lease version", () => {
    const value = evidence()
    setField(value, "checkpoints", { identity: { ...scope, turnLeaseVersion: 6 } })
    expect(analyze(value)).toMatchObject({ outcome: "hold", reason: "identity_mismatch" })
  })

  it("rejects top-level schema mismatch before considering a nested terminal readback", () => {
    const value = terminalEvidence()
    value.schemaVersion = "legacy"
    const result = analyzeChildAttemptCrashRecoveryEvidence(scope, value)
    expect(result).toMatchObject({ outcome: "hold", reason: "evidence_unavailable", retainBudgetHold: true })
    expect(result).not.toHaveProperty("resultDigest")
    expect(value.finishReadbacks).toHaveLength(1)
  })

  it("rejects top-level owner mismatch before considering a nested terminal readback", () => {
    const value = terminalEvidence()
    value.identity = { ...scope, userId: "another-user" }
    const result = analyzeChildAttemptCrashRecoveryEvidence(scope, value)
    expect(result).toMatchObject({ outcome: "hold", reason: "identity_mismatch", retainBudgetHold: true })
    expect(result).not.toHaveProperty("resultDigest")
    expect(value.finishReadbacks).toHaveLength(1)
  })

  it("preserves an exact committed result while holding contradictory usage evidence", () => {
    const value = terminalEvidence()
    value.usage = { schemaVersion: VERSION, started: 2, settled: 1, state: "complete", ack: "settled" }
    expect(analyze(value)).toMatchObject({ outcome: "preserve_terminal_candidate", retainBudgetHold: true })
  })

  it("preserves an exact committed result after an unknown finish ACK", () => {
    expect(analyze(terminalEvidence())).toEqual({
      outcome: "preserve_terminal_candidate", status: "completed", resultDigest: RESULT_DIGEST, retainBudgetHold: true,
    })
  })

  it("preserves the exact result but always retains the budget hold after an unknown Web start ACK", () => {
    const value = terminalEvidence()
    value.webStartAck = "unknown"
    value.providerInvocation = "not_authorized"
    value.model = { schemaVersion: VERSION, started: 0, completed: 0, failed: 0, effects: 0, state: "none" }
    value.usage = { schemaVersion: VERSION, started: 0, settled: 0, state: "none", ack: "none" }
    value.budget = { schemaVersion: VERSION, state: "settled", reservations: 1, releases: 0, settlements: 1 }
    expect(analyze(value)).toEqual({
      outcome: "preserve_terminal_candidate", status: "completed", resultDigest: RESULT_DIGEST, retainBudgetHold: true,
    })
  })

  it.each([
    ["missing sequence proof", (value: Record<string, unknown>) => { value.sequenceProof = null }],
    ["gapped sequence", (value: Record<string, unknown>) => {
      const current = value.sequenceProof as Record<string, unknown>
      const entries = current.entries as Record<string, unknown>[]
      current.throughSequence = entries.length + 1
    }],
    ["out-of-order sequence", (value: Record<string, unknown>) => {
      value.webStartAck = "rejected"
      value.sequenceProof = sequence(value)
      const current = value.sequenceProof as Record<string, unknown>
      const entries = current.entries as Record<string, unknown>[]
      ;[entries[0], entries[1]] = [entries[1], entries[0]]
    }],
    ["stale lease sequence entry", (value: Record<string, unknown>) => {
      const current = value.sequenceProof as Record<string, unknown>
      const entries = current.entries as Record<string, unknown>[]
      entries[0] = { ...entries[0], identity: { ...scope, turnLeaseVersion: 6 } }
    }],
  ])("fails closed for %s", (_label, mutate) => {
    const value = evidence()
    mutate(value)
    expect(analyzeProvidedSequence(value)).toMatchObject({ outcome: "hold", retainBudgetHold: true })
  })

  it("preserves the committed user result while retaining an unresolved usage and budget hold", () => {
    const value = terminalEvidence()
    value.usage = { schemaVersion: VERSION, started: 1, settled: 0, state: "unknown", ack: "unknown" }
    value.budget = { schemaVersion: VERSION, state: "held", reservations: 1, releases: 0, settlements: 0 }
    expect(analyze(value)).toEqual({
      outcome: "preserve_terminal_candidate", status: "completed", resultDigest: RESULT_DIGEST, retainBudgetHold: true,
    })
  })

  it("retains the budget hold when a provider may have run but usage evidence is absent", () => {
    const value = terminalEvidence()
    value.providerInvocation = "may_have_started"
    value.model = { schemaVersion: VERSION, started: 0, completed: 0, failed: 0, effects: 0, state: "none" }
    value.usage = { schemaVersion: VERSION, started: 0, settled: 0, state: "none", ack: "none" }
    value.budget = { schemaVersion: VERSION, state: "none", reservations: 0, releases: 0, settlements: 0 }
    expect(analyze(value)).toMatchObject({ outcome: "preserve_terminal_candidate", retainBudgetHold: true })
  })

  it("retains the budget hold after an accepted start ACK with no usage rows", () => {
    const value = terminalEvidence()
    value.providerInvocation = "not_authorized"
    value.model = { schemaVersion: VERSION, started: 0, completed: 0, failed: 0, effects: 0, state: "none" }
    value.usage = { schemaVersion: VERSION, started: 0, settled: 0, state: "none", ack: "none" }
    value.budget = { schemaVersion: VERSION, state: "none", reservations: 0, releases: 0, settlements: 0 }
    expect(analyze(value)).toMatchObject({ outcome: "preserve_terminal_candidate", retainBudgetHold: true })
  })

  it("retains the budget hold when provider evidence contradicts a not-authorized marker", () => {
    const value = terminalEvidence()
    value.providerInvocation = "not_authorized"
    value.webStartAck = "rejected"
    expect(analyze(value)).toMatchObject({ outcome: "preserve_terminal_candidate", retainBudgetHold: true })
  })

  it.each([
    ["missing readback", []],
    ["duplicate readback", [readback(), readback()]],
    ["stale attempt readback", [readback({ identity: { ...scope, taskAttempt: 1 } })]],
    ["changed result digest", [readback({ resultDigest: "b".repeat(64) })]],
    ["uncommitted readback", [readback({ commitState: "unknown" })]],
    ["missing terminal receipt", [readback({ terminalReceiptCount: 0 })]],
  ])("does not confirm an unknown finish ACK with %s", (_name, readbacks) => {
    const value = terminalEvidence()
    value.finishReadbacks = readbacks
    expect(analyze(value).outcome).toBe("hold")
  })

  it("keeps provider-started attempts held until an exact terminal finish receipt exists", () => {
    const value = evidence()
    setField(value, "checkpoints", { state: "provider_may_have_started" })
    value.providerInvocation = "may_have_started"
    value.model = { schemaVersion: VERSION, started: 1, completed: 0, failed: 0, effects: 0, state: "incomplete" }
    expect(analyze(value)).toMatchObject({ outcome: "hold", retainBudgetHold: true })
  })

  it("does not export an evidence brand factory", () => {
    expect("brandTrustedChildAttemptCrashRecoveryEvidence" in recovery).toBe(false)
  })
})
