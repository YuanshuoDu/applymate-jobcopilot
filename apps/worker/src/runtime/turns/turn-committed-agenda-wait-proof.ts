import { canonicalJson } from "@jobcopilot/shared"
import {
  parseTaskGraphRepairOf,
  parseTaskGraphRepairReceipt,
  parseTaskGraphVerificationCriterionIds,
  parseTaskGraphVerificationReport,
  taskGraphVerificationReportMatchesStatus,
  type TaskGraphVerificationReport,
} from "../subagents/task-graph-command-port.js"

type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
type WaitProof = Readonly<{ id: string; receipt: string }>

const MAX_TARGETS = 8
const MAX_ID_LENGTH = 256
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1_000
const MAX_OUTCOME_BYTES = 16 * 1024
const MAX_RECEIPT_BYTES = 32 * 1024
const MAX_FAILURE_BYTES = 500
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "closed"])
const STATUSES = new Set(["queued", "running", "retrying", "waiting", "waiting_for_user", ...TERMINAL])

function parse(value: unknown): unknown {
  if (typeof value !== "string") return value
  try { return JSON.parse(value) as unknown } catch { return undefined }
}

function record(value: unknown): Row | null {
  const parsed = parse(value)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try {
    const prototype = Object.getPrototypeOf(parsed)
    if (prototype !== Object.prototype && prototype !== null) return null
    for (const key of Reflect.ownKeys(parsed)) {
      if (typeof key !== "string") return null
      const descriptor = Object.getOwnPropertyDescriptor(parsed, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) return null
    }
    return parsed as Row
  } catch { return null }
}

function exactKeys(value: Row, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Reflect.ownKeys(value)
  const allowed = new Set([...required, ...optional])
  return required.every(key => Object.hasOwn(value, key))
    && keys.length >= required.length && keys.every(key => typeof key === "string" && allowed.has(key))
}

function denseArray(value: unknown, maximum: number): value is unknown[] {
  if (!Array.isArray(value) || value.length > maximum || Reflect.ownKeys(value).length !== value.length + 1) return false
  return Array.from({ length: value.length }, (_, index) => Object.hasOwn(value, index)).every(Boolean)
}

function safeJson(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (depth >= 8 || typeof value !== "object" || seen.has(value)) return false
  seen.add(value)
  try {
    if (Array.isArray(value)) return denseArray(value, MAX_OUTCOME_BYTES) && value.every(item => safeJson(item, depth + 1, seen))
    const row = record(value)
    return !!row && Object.values(row).every(item => safeJson(item, depth + 1, seen))
  } finally { seen.delete(value) }
}

function ids(value: unknown, allowEmpty = false): string[] | null {
  const parsed = parse(value)
  if (!denseArray(parsed, MAX_TARGETS) || (!allowEmpty && parsed.length === 0)
    || !parsed.every(id => typeof id === "string" && id.length > 0 && id.length <= MAX_ID_LENGTH && id.trim() === id)
    || new Set(parsed).size !== parsed.length) return null
  const sorted = [...parsed] as string[]
  sorted.sort()
  return parsed.every((id, index) => id === sorted[index]) ? sorted : null
}

function timestamp(value: unknown): number | null {
  const date = value instanceof Date ? value : new Date(String(value))
  const time = date.getTime()
  return Number.isFinite(time) ? time : null
}

function validReport(value: unknown, status: string): TaskGraphVerificationReport | null {
  const raw = record(value)
  const criteria = raw && denseArray(raw.criteria, 8) ? raw.criteria.map(record) : null
  const criterionIds = criteria?.every(item => item && typeof item.criterionId === "string")
    ? parseTaskGraphVerificationCriterionIds(criteria.map(item => item?.criterionId)) : undefined
  if (!raw || !criterionIds) return null
  const report = parseTaskGraphVerificationReport(raw, criterionIds)
  if (!report || !taskGraphVerificationReportMatchesStatus(report, status) || canonicalJson(report) !== canonicalJson(raw)) return null
  return report
}

function validRepairReceipt(value: unknown, rootTaskId: string, taskId: string, report: TaskGraphVerificationReport): boolean {
  const raw = record(value)
  if (!raw || raw.graphRootTaskId !== rootTaskId || typeof raw.targetNodeKey !== "string" || typeof raw.targetTaskId !== "string"
    || typeof raw.repairNodeKey !== "string") return false
  const repairOf = parseTaskGraphRepairOf({ graphRootTaskId: raw.graphRootTaskId, nodeKey: raw.targetNodeKey,
    taskId: raw.targetTaskId, criterionIds: raw.criterionIds })
  const receipt = repairOf && parseTaskGraphRepairReceipt(raw, {
    repairOf, repairNodeKey: raw.repairNodeKey, repairTaskId: taskId, report,
  })
  return !!receipt && canonicalJson(receipt) === canonicalJson(raw)
}

function validOutcome(value: Row, waitId: string, mode: string, targets: readonly string[], matched: readonly string[], rootTaskId: string): boolean {
  if (!safeJson(value) || !exactKeys(value, ["waitId", "status", "targetTaskIds", "matchedTaskIds", "tasks"])
    || value.waitId !== waitId || value.status !== "ready" || Buffer.byteLength(canonicalJson(value), "utf8") > MAX_OUTCOME_BYTES) return false
  const outcomeTargets = ids(value.targetTaskIds), outcomeMatched = ids(value.matchedTaskIds)
  if (!outcomeTargets || canonicalJson(outcomeTargets) !== canonicalJson(targets)
    || !outcomeMatched || canonicalJson(outcomeMatched) !== canonicalJson(matched)
    || !denseArray(value.tasks, MAX_TARGETS) || value.tasks.length !== targets.length) return false
  const tasks = value.tasks.map(record)
  if (tasks.some((task, index) => {
    if (!task || !exactKeys(task, ["taskId", "status", "role", "result", "failureReason"], ["verificationReport", "repairReceipt"])
      || task.taskId !== targets[index] || typeof task.status !== "string" || !STATUSES.has(task.status)
      || typeof task.role !== "string" || !task.role.trim() || task.role.length > MAX_ID_LENGTH
      || !(task.failureReason === null || typeof task.failureReason === "string" && Buffer.byteLength(task.failureReason, "utf8") <= MAX_FAILURE_BYTES)
      || !safeJson(task.result) || task.status !== "completed" && task.result !== null
      || task.status !== "failed" && task.failureReason !== null) return true
    if (Object.hasOwn(task, "verificationReport")) {
      const report = validReport(task.verificationReport, task.status)
      if (!report) return true
      if (Object.hasOwn(task, "repairReceipt") && !validRepairReceipt(task.repairReceipt, rootTaskId, task.taskId, report)) return true
    } else if (Object.hasOwn(task, "repairReceipt")) return true
    return false
  })) return false
  const terminal = tasks.filter((task): task is Row => !!task && typeof task.status === "string" && TERMINAL.has(task.status))
    .map(task => String(task.taskId)).sort()
  return matched.every(id => terminal.includes(id)) && (mode !== "all" || canonicalJson(terminal) === canonicalJson(matched))
    && (mode !== "all" || matched.length === targets.length)
}

/** Validates the canonical root Wait consumer receipt and binds it to its row deadline and exact owner scope. */
export function readCommittedAgendaWaitProof(row: Row, scope: Scope, stepId: string): WaitProof | null {
  const targets = ids(row.targetTaskIds), matched = ids(row.matchedTaskIds)
  const stored = record(row.result), request = record(stored?.request), outcome = record(stored?.outcome)
  const mode = row.mode
  if (!targets || targets.length === 0 || !matched || !stored || !outcome || !request
    || !exactKeys(stored, ["request", "outcome"]) || !exactKeys(request, ["targetTaskIds", "mode", "timeoutMs"])
    || !["all", "any"].includes(String(mode)) || row.status !== "ready"
    || row.userId !== scope.userId || row.sessionId !== scope.sessionId || row.turnId !== scope.turnId
    || row.parentTaskId !== scope.rootTaskId || row.stepId !== stepId
    || typeof row.id !== "string" || !row.id || row.id.trim() !== row.id || row.id.length > MAX_ID_LENGTH
    || typeof row.idempotencyKey !== "string" || !row.idempotencyKey || row.idempotencyKey.trim() !== row.idempotencyKey || row.idempotencyKey.length > MAX_ID_LENGTH
    || matched.some(id => !targets.includes(id)) || matched.length === 0 || mode === "all" && matched.length !== targets.length
    || request.mode !== mode || !Number.isSafeInteger(request.timeoutMs) || Number(request.timeoutMs) < 1 || Number(request.timeoutMs) > MAX_TIMEOUT_MS
    || canonicalJson(ids(request.targetTaskIds)) !== canonicalJson(targets)) return null
  const createdAt = timestamp(row.createdAt), deadlineAt = timestamp(row.deadlineAt), suspendedAt = timestamp(row.suspendedAt)
  const resolvedAt = row.resolvedAt === null ? null : timestamp(row.resolvedAt), consumedAt = timestamp(row.consumedAt)
  if (createdAt === null || deadlineAt === null || suspendedAt === null || (resolvedAt === null && row.resolvedAt !== null) || consumedAt === null
    || deadlineAt !== createdAt + Number(request.timeoutMs)
    || suspendedAt < createdAt || (suspendedAt > deadlineAt && resolvedAt === null)
    || (resolvedAt !== null && (resolvedAt < createdAt || resolvedAt >= deadlineAt))
    || consumedAt < suspendedAt || (resolvedAt !== null && consumedAt < resolvedAt)
    || !validOutcome(outcome, row.id, String(mode), targets, matched, scope.rootTaskId)) return null
  let receipt: string
  try {
    receipt = canonicalJson({ id: row.id, userId: row.userId, sessionId: row.sessionId, turnId: row.turnId,
      parentTaskId: row.parentTaskId, stepId: row.stepId, idempotencyKey: row.idempotencyKey, mode, request, outcome,
      targetTaskIds: targets, matchedTaskIds: matched, createdAt: new Date(createdAt).toISOString(),
      deadlineAt: new Date(deadlineAt).toISOString(), suspendedAt: new Date(suspendedAt).toISOString(),
      resolvedAt: resolvedAt === null ? null : new Date(resolvedAt).toISOString(), consumedAt: new Date(consumedAt).toISOString() })
    if (Buffer.byteLength(receipt, "utf8") > MAX_RECEIPT_BYTES) return null
  } catch { return null }
  return { id: row.id, receipt }
}
