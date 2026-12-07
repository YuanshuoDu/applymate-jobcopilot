import { classifyChildAttemptCrashRecoverySequence } from "./child-attempt-crash-recovery-sequence.js"

/** Pure, default-off decision contract. Callers must obtain the snapshot from a trusted private reader. */
export const CHILD_ATTEMPT_CRASH_RECOVERY_SCHEMA_VERSION = "agent-harness.v2.child-attempt-crash-recovery.v1" as const
export const CHILD_ATTEMPT_CRASH_RECOVERY_ENABLED = false as const
const FINISH_READBACK_SCHEMA = "agent-harness.v2.child-finish-readback.v1" as const

export type ChildAttemptCrashRecoveryIdentity = Readonly<{
  userId: string
  sessionId: string
  turnId: string
  rootTaskId: string
  taskId: string
  taskAttempt: number
  leaseOwnerId: string
  stepId: string
  stepAttempt: number
  turnLeaseVersion: number
}>

export type ChildAttemptCrashRecoveryAnalysis =
  | Readonly<{ outcome: "retry_candidate"; reason: "exact_pre_provider" }>
  | Readonly<{ outcome: "hold"; reason: "evidence_unavailable" | "identity_mismatch" | "attempt_may_have_started" | "evidence_conflict"; retainBudgetHold: true }>
  | Readonly<{ outcome: "preserve_terminal_candidate"; status: "completed" | "failed" | "interrupted" | "cancelled" | "closed";
      resultDigest: string; retainBudgetHold: true }>
export type ChildAttemptCrashRecoveryDecision = Extract<ChildAttemptCrashRecoveryAnalysis, { outcome: "hold" }>

type Identity = ChildAttemptCrashRecoveryIdentity
type Row = Record<string, unknown>
type TerminalStatus = Extract<ChildAttemptCrashRecoveryAnalysis, { outcome: "preserve_terminal_candidate" }>["status"]

function row(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const keys = Reflect.ownKeys(value)
    if (keys.some(key => typeof key !== "string" || !Object.getOwnPropertyDescriptor(value, key)?.enumerable
      || !("value" in Object.getOwnPropertyDescriptor(value, key)!))) return null
    return value as Row
  } catch { return null }
}

function exact(value: Row, keys: readonly string[]): boolean {
  const actual = Reflect.ownKeys(value)
  return actual.length === keys.length && actual.every(key => typeof key === "string" && keys.includes(key))
    && keys.every(key => Object.hasOwn(value, key))
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && value.trim() === value
}

function positive(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0 }
function nonNegative(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0 }
function count(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 10_000 }
function digest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) }

function identity(value: unknown): Identity | null {
  const item = row(value)
  const keys = ["userId", "sessionId", "turnId", "rootTaskId", "taskId", "taskAttempt", "leaseOwnerId", "stepId", "stepAttempt", "turnLeaseVersion"] as const
  if (!item || !exact(item, keys) || !["userId", "sessionId", "turnId", "rootTaskId", "taskId", "leaseOwnerId", "stepId"].every(key => id(item[key]))
    || item.taskId === item.rootTaskId || !positive(item.taskAttempt) || !positive(item.stepAttempt) || !nonNegative(item.turnLeaseVersion)) return null
  return item as unknown as Identity
}

function sameIdentity(left: Identity, right: Identity): boolean {
  return left.userId === right.userId && left.sessionId === right.sessionId && left.turnId === right.turnId
    && left.rootTaskId === right.rootTaskId && left.taskId === right.taskId && left.taskAttempt === right.taskAttempt
    && left.leaseOwnerId === right.leaseOwnerId && left.stepId === right.stepId && left.stepAttempt === right.stepAttempt
    && left.turnLeaseVersion === right.turnLeaseVersion
}

function hold(reason: ChildAttemptCrashRecoveryDecision["reason"]): ChildAttemptCrashRecoveryDecision {
  return { outcome: "hold", reason, retainBudgetHold: true }
}

function parseCheckpoint(value: unknown): { scope: Identity; state: string; terminalStatus: unknown; resultDigest: unknown } | null {
  const item = row(value)
  if (!item || !exact(item, ["schemaVersion", "identity", "state", "terminalStatus", "resultDigest"])
    || item.schemaVersion !== CHILD_ATTEMPT_CRASH_RECOVERY_SCHEMA_VERSION
    || !["pre_provider", "provider_may_have_started", "terminal"].includes(String(item.state))) return null
  const scope = identity(item.identity)
  if (!scope) return null
  if (item.state === "terminal") {
    if (!["completed", "failed", "interrupted", "cancelled", "closed"].includes(String(item.terminalStatus)) || !digest(item.resultDigest)) return null
  } else if (item.terminalStatus !== null || item.resultDigest !== null) return null
  return { scope, state: String(item.state), terminalStatus: item.terminalStatus, resultDigest: item.resultDigest }
}

function parseModel(value: unknown): { started: number; completed: number; failed: number; effects: number; state: string } | null {
  const item = row(value)
  if (!item || !exact(item, ["schemaVersion", "started", "completed", "failed", "effects", "state"])
    || item.schemaVersion !== CHILD_ATTEMPT_CRASH_RECOVERY_SCHEMA_VERSION
    || !["none", "closed", "incomplete", "unknown", "conflict", "mixed"].includes(String(item.state))
    || !count(item.started) || !count(item.completed) || !count(item.failed) || !count(item.effects)) return null
  if (item.state === "none" && (item.started !== 0 || item.completed !== 0 || item.failed !== 0 || item.effects !== 0)
    || item.state === "closed" && (item.started < 1 || item.completed + item.failed !== item.started)) return null
  return { started: item.started as number, completed: item.completed as number, failed: item.failed as number,
    effects: item.effects as number, state: String(item.state) }
}

function parseUsage(value: unknown): { started: number; settled: number; state: string; ack: string } | null {
  const item = row(value)
  if (!item || !exact(item, ["schemaVersion", "started", "settled", "state", "ack"])
    || item.schemaVersion !== CHILD_ATTEMPT_CRASH_RECOVERY_SCHEMA_VERSION
    || !["none", "complete", "incomplete", "unknown", "conflict", "mixed"].includes(String(item.state))
    || !["none", "settled", "observed", "unknown", "mixed"].includes(String(item.ack))
    || !count(item.started) || !count(item.settled)) return null
  if (item.state === "none" && (item.started !== 0 || item.settled !== 0 || item.ack !== "none")
    || item.state === "complete" && (item.started < 1 || item.started !== item.settled
      || (item.ack !== "settled" && item.ack !== "observed"))) return null
  return { started: item.started, settled: item.settled, state: String(item.state), ack: String(item.ack) }
}

function parseBudget(value: unknown): { state: string; reservations: number; releases: number; settlements: number } | null {
  const item = row(value)
  if (!item || !exact(item, ["schemaVersion", "state", "reservations", "releases", "settlements"])
    || item.schemaVersion !== CHILD_ATTEMPT_CRASH_RECOVERY_SCHEMA_VERSION
    || !["none", "prestart_released", "settled", "held", "unknown", "conflict", "mixed"].includes(String(item.state))
    || !count(item.reservations) || !count(item.releases) || !count(item.settlements)) return null
  if (item.state === "none" && (item.reservations !== 0 || item.releases !== 0 || item.settlements !== 0)
    || item.state === "prestart_released" && (item.reservations !== 1 || item.releases !== 1 || item.settlements !== 0)
    || item.state === "settled" && (item.reservations < 1 || item.reservations !== item.settlements || item.releases !== 0)) return null
  return { state: String(item.state), reservations: item.reservations as number, releases: item.releases as number,
    settlements: item.settlements as number }
}

function parseFinishReadback(value: unknown): { scope: Identity; status: TerminalStatus; resultDigest: string } | null {
  const item = row(value)
  if (!item || !exact(item, ["schemaVersion", "identity", "status", "resultDigest", "commitState", "terminalReceiptCount"])
    || item.schemaVersion !== FINISH_READBACK_SCHEMA || item.commitState !== "committed" || item.terminalReceiptCount !== 1
    || !["completed", "failed", "interrupted", "cancelled", "closed"].includes(String(item.status)) || !digest(item.resultDigest)) return null
  const scope = identity(item.identity)
  if (!scope) return null
  return { scope, status: String(item.status) as TerminalStatus, resultDigest: item.resultDigest }
}

function terminal(readback: { status: TerminalStatus; resultDigest: string }): ChildAttemptCrashRecoveryAnalysis {
  return { outcome: "preserve_terminal_candidate", status: readback.status, resultDigest: readback.resultDigest, retainBudgetHold: true }
}

/**
 * Classifies only an exact snapshot. Top-level scope/version is rejected before nested readbacks
 * are inspected. This pure helper never mutates or deletes stored results; future preservation
 * requires a separate exact transaction-bound readback and always keeps the budget hold.
 */
export function analyzeChildAttemptCrashRecoveryEvidence(expectedValue: unknown,
  evidenceValue: unknown): ChildAttemptCrashRecoveryAnalysis {
  try {
    const expected = identity(expectedValue), evidence = row(evidenceValue)
    if (!expected || !evidence || evidence.schemaVersion !== CHILD_ATTEMPT_CRASH_RECOVERY_SCHEMA_VERSION) return hold("evidence_unavailable")
    const observed = identity(evidence.identity)
    if (!observed || !sameIdentity(expected, observed)) return hold("identity_mismatch")
    const checkpoints = Array.isArray(evidence.checkpoints) ? evidence.checkpoints : null
    const readbacks = Array.isArray(evidence.finishReadbacks) ? evidence.finishReadbacks : null
    const readbackCandidate = readbacks?.length === 1 ? parseFinishReadback(readbacks[0]) : null
    const terminalCheckpoint = checkpoints?.length === 1 ? parseCheckpoint(checkpoints[0]) : null
    const trustedReadback = readbackCandidate && sameIdentity(expected, readbackCandidate.scope)
      && terminalCheckpoint?.state === "terminal" && sameIdentity(expected, terminalCheckpoint.scope)
      && readbackCandidate.status === terminalCheckpoint.terminalStatus
      && readbackCandidate.resultDigest === terminalCheckpoint.resultDigest ? readbackCandidate : null
    const preserveReadback = (): ChildAttemptCrashRecoveryAnalysis | null => trustedReadback ? terminal(trustedReadback) : null
    const closedEnvelope = exact(evidence, ["schemaVersion", "identity", "checkpoints", "webStartAck", "providerInvocation", "model", "usage", "budget", "finishAck", "finishReadbacks", "sequenceProof"])
      && checkpoints !== null && readbacks !== null
      && ["not_requested", "rejected", "accepted", "unknown", "mixed"].includes(String(evidence.webStartAck))
      && ["not_authorized", "may_have_started"].includes(String(evidence.providerInvocation))
      && ["none", "confirmed", "unknown"].includes(String(evidence.finishAck))
    if (!closedEnvelope) return preserveReadback() ?? hold("evidence_unavailable")
    if (!checkpoints || !readbacks) return preserveReadback() ?? hold("evidence_unavailable")
    if (checkpoints.length !== 1) return preserveReadback() ?? hold("evidence_conflict")
    const checkpoint = parseCheckpoint(checkpoints[0])
    if (!checkpoint) return preserveReadback() ?? hold("evidence_unavailable")
    if (!sameIdentity(expected, checkpoint.scope)) return preserveReadback() ?? hold("identity_mismatch")
    const model = parseModel(evidence.model), usage = parseUsage(evidence.usage), budget = parseBudget(evidence.budget)
    if (!model || !usage || !budget) return preserveReadback() ?? hold("evidence_unavailable")
    const sequenceDecision = classifyChildAttemptCrashRecoverySequence(evidence.sequenceProof, {
      identity: expected, checkpointState: checkpoint.state, webStartAck: String(evidence.webStartAck),
      providerInvocation: String(evidence.providerInvocation), model, usage, budget,
      finishAck: String(evidence.finishAck), finishReadbackCount: readbacks.length,
    })
    if (!sequenceDecision.valid) return preserveReadback() ?? hold("evidence_conflict")

    if (checkpoint.state === "pre_provider") {
      if (trustedReadback) return terminal(trustedReadback)
      return sequenceDecision.retryCandidate && evidence.finishAck === "none" && readbacks.length === 0
        && evidence.providerInvocation === "not_authorized" && usage.state === "none" && usage.ack === "none"
        && usage.started === 0 && usage.settled === 0
        ? { outcome: "retry_candidate", reason: "exact_pre_provider" }
        : hold("attempt_may_have_started")
    }

    if (!trustedReadback) return hold("attempt_may_have_started")
    if (checkpoint.state !== "terminal" || evidence.finishAck === "none"
      || trustedReadback.status !== checkpoint.terminalStatus || trustedReadback.resultDigest !== checkpoint.resultDigest) return terminal(trustedReadback)
    return terminal(trustedReadback)
  } catch { return hold("evidence_unavailable") }
}

/** No database reader or trusted-evidence issuer exists in this default-off slice. */
export function decideChildAttemptCrashRecovery(expectedValue: unknown, evidenceValue: unknown): ChildAttemptCrashRecoveryDecision {
  const analysis = analyzeChildAttemptCrashRecoveryEvidence(expectedValue, evidenceValue)
  return analysis.outcome === "hold" ? analysis : hold("evidence_unavailable")
}
