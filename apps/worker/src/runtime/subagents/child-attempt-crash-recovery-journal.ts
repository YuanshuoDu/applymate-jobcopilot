import type { ChildAttemptCrashRecoveryIdentity } from "./child-attempt-crash-recovery.js"

const JOURNAL_VERSION = "agent-harness.v2.child-attempt-recovery.v1"
const SEQUENCE_VERSION = "agent-harness.v2.child-attempt-recovery-sequence.v1"
const IDENTITY_KEYS = ["userId", "sessionId", "turnId", "rootTaskId", "taskId", "taskAttempt", "leaseOwnerId", "stepId", "stepAttempt", "turnLeaseVersion"] as const
const JOURNAL_IDENTITY_KEYS = [...IDENTITY_KEYS, "modelStartedEventId"] as const
const JOURNAL_KEYS = ["id", "schemaVersion", "throughSequence", ...JOURNAL_IDENTITY_KEYS] as const
const RECORD_KEYS = ["journalId", "sequence", "schemaVersion", "kind", "routeAttemptId", "provider", "model", "webOperationId",
  "outcome", "settlementAck", "settlement", "terminalStatus", "resultDigest"] as const
const KINDS = new Set([
  "checkpoint_pre_provider", "checkpoint_provider_may_have_started", "checkpoint_terminal", "provider_capability_absent",
  "model_started", "model_completed", "model_failed", "model_effect", "budget_reserved", "budget_reserve_rejected",
  "budget_reservation_unknown", "budget_consumed", "budget_released", "budget_settlement_unknown", "preflight_rejected",
  "web_authorized", "web_authorization_rejected", "web_authorization_unknown", "web_reservation_released",
  "web_reservation_release_unknown", "web_start_accepted", "web_start_rejected", "web_start_unknown",
  "provider_may_have_started", "provider_receipt_unknown", "usage_settled", "finish_attempted", "finish_ack_confirmed",
  "finish_ack_unknown", "finish_committed",
])
const ROUTE_KINDS = new Set([
  "preflight_rejected", "web_authorized", "web_authorization_rejected", "web_authorization_unknown", "web_reservation_released",
  "web_reservation_release_unknown", "web_start_accepted", "web_start_rejected", "web_start_unknown",
  "provider_may_have_started", "provider_receipt_unknown", "usage_settled",
])
const TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled", "closed"])

type Row = Record<string, unknown>
type JournalIdentity = ChildAttemptCrashRecoveryIdentity & Readonly<{ modelStartedEventId: string }>
type SequenceEntry = Readonly<Record<string, unknown>>
type ParsedEntry = { sequence: SequenceEntry; finish?: ChildAttemptCrashRecoveryJournalProjection["finishReceiptCandidates"][number] }

export type ChildAttemptCrashRecoveryJournalProjection = Readonly<{
  journalId: string
  identity: ChildAttemptCrashRecoveryIdentity
  modelStartedEventId: string
  sequenceProof: Readonly<{
    schemaVersion: typeof SEQUENCE_VERSION
    identity: ChildAttemptCrashRecoveryIdentity
    throughSequence: number
    entries: readonly SequenceEntry[]
  }>
  finishReceiptCandidates: readonly Readonly<{
    schemaVersion: "agent-harness.v2.child-finish-readback.v1"
    identity: ChildAttemptCrashRecoveryIdentity
    status: string
    resultDigest: string
  }>[]
}>

function row(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value)
    if (prototype !== Object.prototype && prototype !== null || keys.some(key => typeof key !== "string"
      || !Object.getOwnPropertyDescriptor(value, key)?.enumerable || !("value" in Object.getOwnPropertyDescriptor(value, key)!))) return null
    return value as Row
  } catch { return null }
}

function exact(value: Row, keys: readonly string[]): boolean {
  const actual = Reflect.ownKeys(value)
  return actual.length === keys.length && actual.every(key => typeof key === "string" && keys.includes(key))
    && keys.every(key => Object.hasOwn(value, key))
}

function id(value: unknown, maximum = 200): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function integer(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
}

function identity(value: unknown): JournalIdentity | null {
  const item = row(value)
  if (!item || !exact(item, JOURNAL_IDENTITY_KEYS)
    || !["userId", "sessionId", "turnId", "rootTaskId", "taskId", "leaseOwnerId", "stepId", "modelStartedEventId"].every(key => key in item)) return null
  if (!["userId", "sessionId", "turnId", "rootTaskId", "taskId", "leaseOwnerId", "stepId", "modelStartedEventId"].every(key => id(item[key]))
    || item.taskId === item.rootTaskId || !integer(item.taskAttempt, 1) || !integer(item.stepAttempt, 1) || !integer(item.turnLeaseVersion, 0)) return null
  return item as unknown as JournalIdentity
}

function sameIdentity(left: JournalIdentity, right: JournalIdentity): boolean {
  return JOURNAL_IDENTITY_KEYS.every(key => left[key] === right[key])
}

function sequenceNumber(value: unknown): number | null {
  const parsed = typeof value === "number" ? value
    : typeof value === "string" && /^(?:[1-9][0-9]{0,4})$/.test(value) ? Number(value) : Number.NaN
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 10_000 ? parsed : null
}

function digest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) }

function entry(value: unknown, journalId: string, expected: JournalIdentity, sequence: number):
  ParsedEntry | null {
  const item = row(value), actualSequence = item ? sequenceNumber(item.sequence) : null
  if (!item || !exact(item, RECORD_KEYS) || item.journalId !== journalId || actualSequence !== sequence
    || item.schemaVersion !== SEQUENCE_VERSION || typeof item.kind !== "string" || !KINDS.has(item.kind)) return null
  const hasRoute = ROUTE_KINDS.has(item.kind)
  let route: Readonly<{ attemptId: string; provider: string; model: string }> | undefined
  if (hasRoute) {
    if (typeof item.routeAttemptId !== "string" || !/^route-[1-3]$/.test(item.routeAttemptId)
      || ![item.provider, item.model].every(part => id(part, 128))) return null
    route = { attemptId: item.routeAttemptId, provider: item.provider as string, model: item.model as string }
    if (item.kind === "web_authorized" ? !id(item.webOperationId, 256) : item.webOperationId !== null) return null
  } else if ([item.routeAttemptId, item.provider, item.model, item.webOperationId].some(part => part !== null)) return null

  const isUsage = item.kind === "usage_settled"
  let usage: Readonly<{ outcome: "success" | "error"; settlementAck: "settled" | "observed" | "unknown" }> | undefined
  if (isUsage) {
    if (item.outcome !== "success" && item.outcome !== "error"
      || item.settlementAck !== "settled" && item.settlementAck !== "observed" && item.settlementAck !== "unknown") return null
    usage = { outcome: item.outcome, settlementAck: item.settlementAck }
  } else if (item.outcome !== null || item.settlementAck !== null) return null
  let budgetSettlement: "consumed" | "released" | undefined
  if (item.kind === "budget_settlement_unknown") {
    if (item.settlement !== "consumed" && item.settlement !== "released") return null
    budgetSettlement = item.settlement
  } else if (item.settlement !== null) return null

  let finish: ChildAttemptCrashRecoveryJournalProjection["finishReceiptCandidates"][number] | undefined
  if (item.kind === "finish_committed") {
    if (typeof item.terminalStatus !== "string" || !TERMINAL_STATUSES.has(item.terminalStatus) || !digest(item.resultDigest)) return null
    finish = { schemaVersion: "agent-harness.v2.child-finish-readback.v1", identity: baseIdentity(expected),
      status: item.terminalStatus, resultDigest: item.resultDigest }
  } else if (item.terminalStatus !== null || item.resultDigest !== null) return null

  return {
    sequence: { schemaVersion: SEQUENCE_VERSION, identity: baseIdentity(expected), sequence, kind: item.kind,
      ...(route ? { route } : {}), ...(usage ?? {}),
      ...(budgetSettlement ? { settlement: budgetSettlement } : {}) },
    ...(finish ? { finish } : {}),
  }
}

function baseIdentity(value: JournalIdentity): ChildAttemptCrashRecoveryIdentity {
  return { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId, rootTaskId: value.rootTaskId,
    taskId: value.taskId, taskAttempt: value.taskAttempt, leaseOwnerId: value.leaseOwnerId, stepId: value.stepId,
    stepAttempt: value.stepAttempt, turnLeaseVersion: value.turnLeaseVersion }
}

/**
 * Projects rows only. It checks completeness against the supplied persisted high-water, but authenticates neither the
 * owner-scoped reader nor database authority. A future caller must lock the exact owner-scoped header and read all
 * records for that journal with ORDER BY sequence before passing either value here.
 */
export function projectUntrustedChildAttemptCrashRecoveryJournal(parentRowsValue: unknown, recordRowsValue: unknown,
  expectedValue: unknown): ChildAttemptCrashRecoveryJournalProjection | null {
  try {
    if (!Array.isArray(parentRowsValue) || parentRowsValue.length !== 1 || !Array.isArray(recordRowsValue)
      || recordRowsValue.length < 1 || recordRowsValue.length > 10_000) return null
    const parent = row(parentRowsValue[0]), expected = identity(expectedValue)
    const throughSequence = parent ? sequenceNumber(parent.throughSequence) : null
    if (!parent || !exact(parent, JOURNAL_KEYS) || !expected || parent.schemaVersion !== JOURNAL_VERSION
      || !id(parent.id, 256) || throughSequence === null || recordRowsValue.length !== throughSequence) return null
    const observed = identity({
      userId: parent.userId, sessionId: parent.sessionId, turnId: parent.turnId, rootTaskId: parent.rootTaskId,
      taskId: parent.taskId, taskAttempt: parent.taskAttempt, leaseOwnerId: parent.leaseOwnerId,
      stepId: parent.stepId, stepAttempt: parent.stepAttempt, turnLeaseVersion: parent.turnLeaseVersion,
      modelStartedEventId: parent.modelStartedEventId,
    })
    if (!observed || !sameIdentity(expected, observed)) return null
    const parsed: ParsedEntry[] = []
    for (let index = 0; index < recordRowsValue.length; index += 1) {
      if (!Object.hasOwn(recordRowsValue, index)) return null
      const current = entry(recordRowsValue[index], parent.id as string, expected, index + 1)
      if (!current) return null
      parsed.push(current)
    }
    const entries = parsed.map(item => item.sequence)
    const finishReceiptCandidates = parsed.flatMap(item => item.finish ? [item.finish] : [])
    return { journalId: parent.id as string, identity: baseIdentity(expected), modelStartedEventId: expected.modelStartedEventId,
      sequenceProof: { schemaVersion: SEQUENCE_VERSION, identity: baseIdentity(expected), throughSequence, entries },
      finishReceiptCandidates }
  } catch { return null }
}
