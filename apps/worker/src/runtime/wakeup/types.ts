export const AGENT_TURN_WAKEUP_TOPIC = "agent.turn.wakeup"

/** Process-local opt-in for holding a verified reviewed Fill wake. */
export const SETTLED_FILL_WAKE_HOLD_MODE: unique symbol = Symbol("settled-fill-wakeup-hold")
declare const settledFillWakeOwnersBrand: unique symbol
export type SettledFillWakeOwners = Readonly<{ [settledFillWakeOwnersBrand]: true }>
declare const applicationFillTerminalOnlyWakeBrand: unique symbol
export type ApplicationFillTerminalOnlyWake = Readonly<{ [applicationFillTerminalOnlyWakeBrand]: true }>
export type ApplicationFillTerminalOnlyScope = Readonly<{
  userId: string; sessionId: string; fillTurnId: string; rootTaskId: string; applicationTaskId: string
  jobId: string; approvalId: string; fillerTaskId: string; fillerAttemptCount: number; priorLeaseVersion: number
}>
export type ApplicationFillTerminalOnlyDispatch = Readonly<{
  scope: ApplicationFillTerminalOnlyScope; payload: AgentTurnWakeupPayload; outboxId: string; constraintHash: string; generation: number
}>
export type WakeupConsumerOptions = Readonly<{
  settledFillWakeHold?: typeof SETTLED_FILL_WAKE_HOLD_MODE
  settledFillWakeOwners?: SettledFillWakeOwners
  applicationFillTerminalOnlyWake?: ApplicationFillTerminalOnlyWake
}>

export type WaitKind = "approval" | "question"
export type WaitOutcome = "approved" | "rejected" | "answered"
export type WakeRow = Record<string, unknown>
export type WakeCursor = Readonly<{ createdAt: string; id: string }>
export type WakeIdentity = Readonly<{
  userId: string; sessionId: string; turnId: string; turnRevision: number; applicationTaskId: string
  jobId: string; approvalId: string; approvalScopeHash: string; itemId: string; toolCallId: string
}>
export type SettledFillHoldResult = "not_candidate" | "acknowledged" | "skipped"

export interface AgentTurnWakeupPayload {
  eventId: string
  sessionId: string
  turnId: string
  itemId: string
  waitKind: WaitKind
  waitId: string
  toolCallId: string | null
  status: WaitOutcome
  nextTurnRevision: number
}

export interface WakeupResult {
  status: "resumed" | "already_resumed" | "ignored" | "deferred"
  sessionId: string
  turnId: string
  itemId: string
  toolCallId: string | null
}

export function parseWakeup(value: unknown): AgentTurnWakeupPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const payload = row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
    ? row.payload as Record<string, unknown>
    : null
  if (!payload || row.type !== "turn.wakeup") return null
  if (typeof row.eventId !== "string" || typeof row.sessionId !== "string" || typeof row.turnId !== "string") return null
  if (typeof row.itemId !== "string" || typeof payload.itemId !== "string" || payload.itemId !== row.itemId) return null
  if (payload.waitKind !== "approval" && payload.waitKind !== "question") return null
  if (typeof payload.waitId !== "string" || typeof payload.nextTurnRevision !== "number" || !Number.isSafeInteger(payload.nextTurnRevision)) return null
  if (payload.status !== "approved" && payload.status !== "rejected" && payload.status !== "answered") return null
  if (payload.toolCallId !== null && typeof payload.toolCallId !== "string") return null
  return {
    eventId: row.eventId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    itemId: row.itemId,
    waitKind: payload.waitKind,
    waitId: payload.waitId,
    toolCallId: payload.toolCallId as string | null,
    status: payload.status,
    nextTurnRevision: payload.nextTurnRevision,
  }
}

export function isReviewedSubmitWakeCandidate(payload: AgentTurnWakeupPayload): boolean {
  return payload.waitKind === "approval" && payload.status === "approved"
    && (payload.waitId.startsWith("application-fill:") || payload.toolCallId?.startsWith("application-submit:") === true)
}

/** Detects malformed protected intent envelopes before generic dispatch can inspect them. */
export function isPotentialReviewedSubmitWake(value: unknown): boolean {
  const envelope = readWakeObject(value), payload = readWakeObject(envelope?.payload)
  const named = (typeof payload?.waitId === "string" && payload.waitId.startsWith("application-fill:"))
    || (typeof payload?.toolCallId === "string" && payload.toolCallId.startsWith("application-submit:"))
  return named === true && payload?.status !== "rejected"
}

export function reviewedSubmitCandidateTaskId(payload: AgentTurnWakeupPayload): string | null {
  const waitTask = /^application-fill:([^:]+):/.exec(payload.waitId)?.[1]
  const toolTask = /^application-submit:(.+)$/.exec(payload.toolCallId ?? "")?.[1]
  const candidate = waitTask ?? toolTask
  return validWakeId(candidate) ? candidate : null
}

export function sameWakeup(left: AgentTurnWakeupPayload, right: AgentTurnWakeupPayload): boolean {
  return left.eventId === right.eventId && left.sessionId === right.sessionId && left.turnId === right.turnId
    && left.itemId === right.itemId && left.waitKind === right.waitKind && left.waitId === right.waitId
    && left.toolCallId === right.toolCallId && left.status === right.status && left.nextTurnRevision === right.nextTurnRevision
}

export function readWakeObject(value: unknown): WakeRow | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { return Object.getPrototypeOf(parsed) === Object.prototype ? parsed as WakeRow : null } catch { return null }
}

export function sameWakeRowRecord(actual: WakeRow | null, expected: WakeRow): boolean {
  return !!actual && Object.keys(actual).sort().join(",") === Object.keys(expected).sort().join(",")
    && Object.entries(expected).every(([key, value]) => actual[key] === value)
}

export function isExactWakeEnvelope(value: unknown, payload: AgentTurnWakeupPayload): boolean {
  const row = readWakeObject(value), body = readWakeObject(row?.payload)
  const envelopeKeys = ["eventId","sessionId","turnId","itemId","taskId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload"]
  const payloadKeys = ["waitKind","waitId","itemId","turnId","toolCallId","status","nextTurnRevision","answerAvailable"]
  return !!row && !!body && Object.keys(row).sort().join(",") === envelopeKeys.sort().join(",")
    && Object.keys(body).sort().join(",") === payloadKeys.sort().join(",")
    && row.eventId === payload.eventId && row.sessionId === payload.sessionId && row.turnId === payload.turnId
    && row.itemId === payload.itemId && row.taskId === null && row.type === "turn.wakeup" && row.actor === "user"
    && row.correlationId === payload.turnId && validWakeId(row.causationId) && typeof row.sequence === "string" && /^[0-9]+$/.test(row.sequence)
    && typeof row.idempotencyKey === "string" && row.idempotencyKey.startsWith("agent-wait-command:")
    && row.idempotencyKey.endsWith(":wakeup") && body.waitKind === payload.waitKind && body.waitId === payload.waitId
    && body.itemId === payload.itemId && body.turnId === payload.turnId && body.toolCallId === payload.toolCallId
    && body.status === payload.status && body.nextTurnRevision === payload.nextTurnRevision
    && (body.answerAvailable === false || body.answerAvailable === "[REDACTED]")
}

export function validWakeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}

export function readWakeCursor(row: WakeRow): WakeCursor | null {
  if (!validWakeId(row.id)) return null
  const createdAt = typeof row.createdAt === "string" ? row.createdAt
    : row.createdAt instanceof Date && Number.isFinite(row.createdAt.getTime())
      ? row.createdAt.toISOString().replace("T", " ").replace("Z", "") : null
  return createdAt && Number.isFinite(Date.parse(createdAt)) ? { createdAt, id: row.id } : null
}
export function date(value: unknown): Date | null {
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null
}

export function exactWakeKeys(value: WakeRow, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join(",") === [...keys].sort().join(",")
}
export function readWakeRecord(value: unknown): WakeRow {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  try { return Object.getPrototypeOf(parsed) === Object.prototype ? parsed as WakeRow : {} } catch { return {} }
}
export function validWakeEventId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value
}
export function wakeSequenceBefore(left: unknown, right: unknown): boolean {
  return typeof left === "string" && typeof right === "string" && /^[0-9]+$/.test(left) && /^[0-9]+$/.test(right)
    && BigInt(left) < BigInt(right)
}
export function matchesIssuedPayload(value: unknown, identity: WakeIdentity, revision: number): boolean {
  const row = readWakeRecord(value)
  return exactWakeKeys(row, ["action", "approvalId", "revision", "scopeHash"])
    && row.approvalId === identity.approvalId && row.action === "submit_application"
    && Number(row.revision) === revision && row.scopeHash === identity.approvalScopeHash
}
export function matchesWakePayload(value: unknown, identity: WakeIdentity, nextRevision: number, allowRedacted: boolean): boolean {
  const row = readWakeRecord(value)
  return exactWakeKeys(row, ["answerAvailable", "itemId", "nextTurnRevision", "status", "toolCallId", "turnId", "waitId", "waitKind"])
    && row.waitKind === "approval" && row.waitId === identity.approvalId && row.itemId === identity.itemId
    && row.turnId === identity.turnId && row.toolCallId === identity.toolCallId && row.status === "approved"
    && Number(row.nextTurnRevision) === nextRevision
    && (allowRedacted ? row.answerAvailable === false || row.answerAvailable === "[REDACTED]" : row.answerAvailable === false)
}
