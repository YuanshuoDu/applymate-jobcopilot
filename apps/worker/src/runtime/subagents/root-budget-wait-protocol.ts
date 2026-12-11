import { createHash } from "node:crypto"

export const ROOT_BUDGET_WAIT_PROTOCOL_V1 = "agent.root-budget-wait.v1" as const
export const ROOT_CHILD_PENDING_BUDGET_WAIT_HANDOFF_V1 = "agent.root-child-pending-budget-wait-handoff.v1" as const
export const MAX_DIRECT_TARGETS = 64
export const TIMEOUT_MS = 60 * 60 * 1_000

export const ROOT_BUDGET_WAIT_STATUSES = ["waiting", "ready", "timed_out", "interrupted", "closed", "scope_conflict"] as const
export type RootBudgetWaitStatus = typeof ROOT_BUDGET_WAIT_STATUSES[number]
export type RootBudgetWaitOutcomeStatus = Exclude<RootBudgetWaitStatus, "waiting">
export type RootBudgetWaitErrorCode = "root_budget_wait_scope_changed"
export type RootBudgetWaitAnchor = Readonly<{
  kind: "task_graph" | "native_command"
  receiptEventId: string
  stepId: string
  stepOrdinal: number
  revision: number | null
}>
export type RootBudgetWaitTaskStatus = "queued" | "running" | "retrying" | "waiting" | "waiting_for_user"
  | "completed" | "failed" | "interrupted" | "cancelled" | "closed"
export type RootBudgetWaitTaskFailureCode = "budget_exhausted"
export type RootBudgetWaitOutcome = Readonly<{
  protocol: typeof ROOT_BUDGET_WAIT_PROTOCOL_V1
  waitId: string
  status: RootBudgetWaitOutcomeStatus
  errorCode: RootBudgetWaitErrorCode | null
  deadlineAt: string
  targetTaskIds: readonly string[]
  matchedTaskIds: readonly string[]
  tasks: readonly Readonly<{
    taskId: string
    status: RootBudgetWaitTaskStatus
    role: string
    subtreeComplete: boolean
    pendingDescendantCount: number
    resultSummary: string | null
    failureReason: string | null
    failureCode?: RootBudgetWaitTaskFailureCode | null
  }>[]
}>
export type RootBudgetWaitProjection = Readonly<{
  id: `root-budget-wait:${string}`
  kind: "root_budget_wait_outcome"
  outcome: RootBudgetWaitOutcome
}>
export type RootChildPendingBudgetWaitHandoff = Readonly<{
  protocol: typeof ROOT_CHILD_PENDING_BUDGET_WAIT_HANDOFF_V1
  stepId: string
}>

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const ROLE = /^[a-z][a-z0-9_-]{0,63}$/
const TASK_STATUSES = new Set<RootBudgetWaitTaskStatus>([
  "queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed",
])
const TERMINAL_TASK_STATUSES = new Set<RootBudgetWaitTaskStatus>(["completed", "failed", "interrupted", "cancelled", "closed"])
const OUTCOME_STATUSES = new Set<RootBudgetWaitOutcomeStatus>(["ready", "timed_out", "interrupted", "closed", "scope_conflict"])
const MAX_SUMMARY_BYTES = 512
const MAX_FAILURE_BYTES = 256
const MAX_PENDING_DESCENDANTS = 100_000

type Row = Record<string, unknown>
function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value
  try { return JSON.parse(value) as unknown } catch { return undefined }
}
function row(value: unknown): Row | null {
  const parsed = parseJson(value)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { return Object.getPrototypeOf(parsed) === Object.prototype ? parsed as Row : null } catch { return null }
}
function exact(value: Row, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join(",") === [...keys].sort().join(",")
}
function id(value: unknown): value is string { return typeof value === "string" && ID.test(value) }
function boundedText(value: unknown, maxBytes: number): value is string | null {
  return value === null || typeof value === "string" && Buffer.byteLength(value, "utf8") <= maxBytes
}
function canonicalDate(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 32) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}
function sortedIds(value: unknown, allowEmpty: boolean): value is string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > MAX_DIRECT_TARGETS || !value.every(id)) return false
  const unique = new Set(value)
  return unique.size === value.length && value.every((entry, index) => index === 0 || value[index - 1]! < entry)
}

export function parseRootBudgetWaitTargetTaskIds(value: unknown): readonly string[] | null {
  const parsed = parseJson(value)
  return sortedIds(parsed, false) ? [...parsed] : null
}

export function parseRootBudgetWaitMatchedTaskIds(value: unknown, targetTaskIds: readonly string[]): readonly string[] | null {
  const parsed = parseJson(value)
  if (!sortedIds(targetTaskIds, false) || !sortedIds(parsed, true) || parsed.some(taskId => !targetTaskIds.includes(taskId))) return null
  return [...parsed]
}

export function rootBudgetWaitCandidateStepId(waitId: string): string | null {
  if (!id(waitId)) return null
  const digest = createHash("sha256").update(waitId, "utf8").digest("hex")
  return `root-budget-wake:${digest}`
}

export function rootBudgetWaitIdentity(rootTaskId: string, stepId: string, receiptEventId: string): string {
  return `root-budget-wait:${createHash("sha256").update(`${rootTaskId}\0${stepId}\0${receiptEventId}`, "utf8").digest("hex")}`
}

export function rootChildPendingBudgetWaitHandoff(stepId: string): RootChildPendingBudgetWaitHandoff | null {
  return id(stepId) ? { protocol: ROOT_CHILD_PENDING_BUDGET_WAIT_HANDOFF_V1, stepId } : null
}

export function parseRootChildPendingBudgetWaitHandoff(value: unknown, expectedStepId: string): RootChildPendingBudgetWaitHandoff | null {
  const candidate = row(value)
  if (!candidate || !exact(candidate, ["protocol", "stepId"]) || candidate.protocol !== ROOT_CHILD_PENDING_BUDGET_WAIT_HANDOFF_V1
    || !id(expectedStepId) || candidate.stepId !== expectedStepId) return null
  return { protocol: ROOT_CHILD_PENDING_BUDGET_WAIT_HANDOFF_V1, stepId: expectedStepId }
}

export function parseRootChildPendingBudgetWaitHandoffEvidence(stepValue: unknown, eventValues: unknown,
  scope: Readonly<{ sessionId: string; turnId: string; rootTaskId: string }>, expectedStepId: string): "absent" | "valid" | null {
  const step = row(stepValue)
  if (!step || !id(scope.sessionId) || !id(scope.turnId) || !id(scope.rootTaskId) || !id(expectedStepId)
    || step.id !== expectedStepId || step.sessionId !== scope.sessionId || step.turnId !== scope.turnId
    || step.taskId !== scope.rootTaskId || step.attempt !== 1 || typeof step.ordinal !== "number"
    || step.ordinal < 0 || !Number.isSafeInteger(step.ordinal)) return null
  if (!Array.isArray(eventValues)) return null
  const events = eventValues.map(value => row(value))
  if (events.some(event => !event || !id(event.id) || event.sessionId !== scope.sessionId || event.turnId !== scope.turnId
    || event.taskId !== scope.rootTaskId || event.correlationId !== expectedStepId)) return null
  const rejected = events.filter((event): event is Row => event?.type === "final.rejected")
  if (rejected.length === 0) return "absent"
  const parsedRejections = rejected.map(event => ({ event, payload: row(event.payload) }))
  const childPending = parsedRejections.filter(entry => entry.payload?.code === "business_precondition_failed"
    && entry.payload.blocker === "child_tasks_pending")
  const markerPresent = parsedRejections.some(entry => entry.payload && Object.hasOwn(entry.payload, "rootBudgetWaitHandoff"))
  if (childPending.length === 0) return markerPresent ? null : "absent"
  if (rejected.length !== 1 || childPending.length !== 1) return null
  const { event: reject, payload: rejection } = childPending[0]!
  const completed = events.filter((event): event is Row => event?.type === "step.completed")
  const finish = completed[0]
  if (!reject || !rejection || !finish) return null
  const rejectPayload = row(reject.payload), finishPayload = row(finish.payload)
  const rejectSequence = eventSequence(reject.sequence), finishSequence = eventSequence(finish.sequence)
  if (events.length !== 2 || rejected.length !== 1 || completed.length !== 1 || step.status !== "completed"
    || !parseRootChildPendingBudgetWaitHandoff(rejection.rootBudgetWaitHandoff, expectedStepId)
    || rejection.taskId !== scope.rootTaskId || reject.taskId !== scope.rootTaskId || reject.correlationId !== expectedStepId || reject.itemId !== null
    || reject.idempotencyKey !== `turn:${scope.turnId}:event:final-rejected:${expectedStepId}` || rejectPayload?.code !== "business_precondition_failed"
    || rejectPayload.blocker !== "child_tasks_pending" || rejectSequence === null || finishSequence === null || rejectSequence >= finishSequence
    || !finishPayload || finishPayload.stepId !== expectedStepId || finishPayload.taskId !== scope.rootTaskId || finishPayload.status !== "completed"
    || finish.taskId !== scope.rootTaskId || finish.correlationId !== expectedStepId || finish.itemId !== null || finish.id === reject.id
    || finish.idempotencyKey !== `turn:${scope.turnId}:event:step-completed:${expectedStepId}`) return null
  return "valid"
}

function eventSequence(value: unknown): bigint | null {
  try {
    const textValue = typeof value === "bigint" ? value.toString() : typeof value === "string" ? value : String(value)
    if (!/^(0|[1-9][0-9]*)$/.test(textValue)) return null
    const sequence = BigInt(textValue)
    return sequence <= 9_223_372_036_854_775_807n ? sequence : null
  } catch { return null }
}

export function parseRootBudgetWaitAnchor(value: unknown): RootBudgetWaitAnchor | null {
  const candidate = row(value)
  if (!candidate || !exact(candidate, ["kind", "receiptEventId", "stepId", "stepOrdinal", "revision"])
    || (candidate.kind !== "task_graph" && candidate.kind !== "native_command") || !id(candidate.receiptEventId) || !id(candidate.stepId)
    || !Number.isSafeInteger(candidate.stepOrdinal) || Number(candidate.stepOrdinal) < 0) return null
  if (candidate.kind === "task_graph") {
    if (!Number.isSafeInteger(candidate.revision) || Number(candidate.revision) < 0) return null
    return { kind: candidate.kind, receiptEventId: candidate.receiptEventId, stepId: candidate.stepId,
      stepOrdinal: Number(candidate.stepOrdinal), revision: Number(candidate.revision) }
  }
  if (candidate.revision !== null) return null
  return { kind: candidate.kind, receiptEventId: candidate.receiptEventId, stepId: candidate.stepId,
    stepOrdinal: Number(candidate.stepOrdinal), revision: null }
}

export function parseRootBudgetWaitOutcome(value: unknown): RootBudgetWaitOutcome | null {
  const candidate = row(value)
  if (!candidate || !exact(candidate, ["protocol", "waitId", "status", "errorCode", "deadlineAt", "targetTaskIds", "matchedTaskIds", "tasks"])
    || candidate.protocol !== ROOT_BUDGET_WAIT_PROTOCOL_V1 || !id(candidate.waitId)
    || typeof candidate.status !== "string" || !OUTCOME_STATUSES.has(candidate.status as RootBudgetWaitOutcomeStatus)
    || !canonicalDate(candidate.deadlineAt)) return null
  const targetTaskIds = parseRootBudgetWaitTargetTaskIds(candidate.targetTaskIds)
  const matchedTaskIds = targetTaskIds ? parseRootBudgetWaitMatchedTaskIds(candidate.matchedTaskIds, targetTaskIds) : null
  if (!targetTaskIds || !matchedTaskIds
    || !Array.isArray(candidate.tasks) || candidate.tasks.length !== targetTaskIds.length) return null
  const status = candidate.status as RootBudgetWaitOutcomeStatus
  if (status === "scope_conflict" ? candidate.errorCode !== "root_budget_wait_scope_changed" || matchedTaskIds.length !== 0
    : candidate.errorCode !== null) return null

  const tasks: RootBudgetWaitOutcome["tasks"][number][] = []
  for (let index = 0; index < candidate.tasks.length; index += 1) {
    const task = row(candidate.tasks[index])
    const hasFailureCode = task !== null && Object.hasOwn(task, "failureCode")
    if (!task || !exact(task, hasFailureCode
      ? ["taskId", "status", "role", "subtreeComplete", "pendingDescendantCount", "resultSummary", "failureReason", "failureCode"]
      : ["taskId", "status", "role", "subtreeComplete", "pendingDescendantCount", "resultSummary", "failureReason"])
      || task.taskId !== targetTaskIds[index] || typeof task.status !== "string" || !TASK_STATUSES.has(task.status as RootBudgetWaitTaskStatus)
      || typeof task.role !== "string" || !ROLE.test(task.role) || typeof task.subtreeComplete !== "boolean"
      || !Number.isSafeInteger(task.pendingDescendantCount) || Number(task.pendingDescendantCount) < 0
      || Number(task.pendingDescendantCount) > MAX_PENDING_DESCENDANTS || !boundedText(task.resultSummary, MAX_SUMMARY_BYTES)
      || !boundedText(task.failureReason, MAX_FAILURE_BYTES)
      || hasFailureCode && task.failureCode !== null && task.failureCode !== "budget_exhausted") return null
    const taskStatus = task.status as RootBudgetWaitTaskStatus
    if (task.subtreeComplete && (!TERMINAL_TASK_STATUSES.has(taskStatus) || task.pendingDescendantCount !== 0)) return null
    if (task.failureCode === "budget_exhausted" && (taskStatus !== "failed" || task.role !== "scout")) return null
    tasks.push({ taskId: task.taskId as string, status: taskStatus, role: task.role as string,
      subtreeComplete: task.subtreeComplete, pendingDescendantCount: Number(task.pendingDescendantCount),
      resultSummary: task.resultSummary as string | null, failureReason: task.failureReason as string | null,
      ...(hasFailureCode ? { failureCode: task.failureCode as RootBudgetWaitTaskFailureCode | null } : {}) })
  }
  const completeIds = tasks.filter(task => task.subtreeComplete).map(task => task.taskId)
  if (status === "scope_conflict") {
    if (matchedTaskIds.length !== 0) return null
  } else if (matchedTaskIds.length !== completeIds.length || matchedTaskIds.some((taskId, index) => taskId !== completeIds[index])) return null
  if (status === "ready" && (completeIds.length !== targetTaskIds.length || tasks.some(task => !task.subtreeComplete))) return null

  return { protocol: ROOT_BUDGET_WAIT_PROTOCOL_V1, waitId: candidate.waitId, status,
    errorCode: candidate.errorCode as RootBudgetWaitErrorCode | null, deadlineAt: candidate.deadlineAt,
    targetTaskIds: [...targetTaskIds], matchedTaskIds: [...matchedTaskIds], tasks }
}

export function rootBudgetWaitOutcomeDigest(value: unknown): string | null {
  const outcome = parseRootBudgetWaitOutcome(value)
  if (!outcome) return null
  return createHash("sha256").update(JSON.stringify(outcome), "utf8").digest("hex")
}

export function parseRootBudgetWaitSha256Digest(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : null
}

/** Projects only fixed-structure dependency state; persisted free text never reaches model context. */
export function projectRootBudgetWaitOutcome(value: unknown): RootBudgetWaitProjection | null {
  const outcome = parseRootBudgetWaitOutcome(value)
  if (!outcome) return null
  return {
    id: `root-budget-wait:${outcome.waitId}`,
    kind: "root_budget_wait_outcome",
    outcome: { ...outcome, targetTaskIds: [...outcome.targetTaskIds], matchedTaskIds: [...outcome.matchedTaskIds],
      tasks: outcome.tasks.map(task => ({ ...task, resultSummary: null, failureReason: null })) },
  }
}
