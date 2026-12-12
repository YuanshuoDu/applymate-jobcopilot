import type { DurableWaitInvocation } from "../tools/coordination-types.js"

type Row = Record<string, unknown>
type ScheduledGateWaitMatcher = Readonly<{ gateTaskId: string; requestAttemptCount: number }>

function date(value: unknown, name: string): Date {
  const parsed = value instanceof Date ? value : new Date(String(value))
  if (!Number.isFinite(parsed.getTime())) throw new TypeError(`${name} is invalid`)
  return parsed
}
function ids(value: unknown): string[] {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return [] } })() : value
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []
}
function object(value: unknown): Record<string, unknown> {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return {} } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const prototype = Object.getPrototypeOf(parsed)
  return prototype === Object.prototype || prototype === null ? parsed as Row : {}
}
function sameIds(left: readonly string[], right: readonly string[]): boolean { return [...left].sort().join("\u0000") === [...right].sort().join("\u0000") }
function scheduledGateReplayMatches(value: unknown, expected?: ScheduledGateWaitMatcher): boolean {
  const request = object(object(value).request)
  if (!Object.hasOwn(request, "scheduledGate")) return expected === undefined
  const marker = object(request.scheduledGate)
  const valid = Object.keys(marker).sort().join(",") === "gateTaskId,requestAttemptCount"
    && typeof marker.gateTaskId === "string" && marker.gateTaskId.trim() === marker.gateTaskId
    && marker.gateTaskId.length > 0 && marker.gateTaskId.length <= 256
    && !/[\u0000-\u001f\u007f]/.test(marker.gateTaskId)
    && Number.isSafeInteger(marker.requestAttemptCount) && Number(marker.requestAttemptCount) >= 0
    && Number(marker.requestAttemptCount) < Number.MAX_SAFE_INTEGER
  if (!valid || !expected) return false
  return marker.gateTaskId === expected.gateTaskId && marker.requestAttemptCount === expected.requestAttemptCount
}

export function durableWaitReplayMatches(
  row: Row, input: DurableWaitInvocation, targetTaskIds: readonly string[], gateMatcher?: ScheduledGateWaitMatcher,
): boolean {
  const createdAt = date(row.createdAt, "createdAt")
  const deadlineAt = date(row.deadlineAt, "deadlineAt")
  const request = object(object(row.result).request)
  const timeoutMs = typeof request.timeoutMs === "number" ? request.timeoutMs : deadlineAt.getTime() - createdAt.getTime()
  const storedTargets = Array.isArray(request.targetTaskIds) ? request.targetTaskIds.filter((value): value is string => typeof value === "string") : ids(row.targetTaskIds)
  const storedMode = typeof request.mode === "string" ? request.mode : String(row.mode)
  return scheduledGateReplayMatches(row.result, gateMatcher)
    && String(row.userId) === input.userId && String(row.sessionId) === input.sessionId && String(row.turnId) === input.turnId
    && String(row.stepId) === input.stepId && storedMode === input.mode && timeoutMs === input.timeoutMs && sameIds(storedTargets, targetTaskIds)
}
