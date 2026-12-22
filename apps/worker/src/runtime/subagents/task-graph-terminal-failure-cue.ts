import { classifyCurrentTaskGraphExecutionFailure, type TaskGraphExecutionFailureCategory } from "./task-graph-failure-category.js"
import { canonicalTaskGraphJson } from "./task-graph-snapshot.js"
import type { PreparedGraphTransition } from "./task-graph-pg-lifecycle.js"
import type { LoadedGraph } from "./task-graph-pg-state.js"

export const TASK_GRAPH_TERMINAL_FAILURE_CUE_SCHEMA = "agent-harness.v2.task-graph-terminal-failure-cue.v1" as const
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; nodeKey: string; taskId: string; attemptCount: number }>
export type TaskGraphTerminalFailureCue = Scope & Readonly<{
  schemaVersion: typeof TASK_GRAPH_TERMINAL_FAILURE_CUE_SCHEMA
  category: "execution_setup_unavailable"
}>
const CUE_KEYS = "attemptCount,category,nodeKey,rootTaskId,schemaVersion,sessionId,taskId,turnId,userId"
const SETUP_INPUT_KEYS = "attemptCount,failureReason,hasNative,hasRepair,nodeKey,retry,role,rootTaskId,sessionId,status,taskId,taskType,templateId,turnEligibility,turnId,userId"
const MAX_ID_LENGTH = 256
const parsedCues = new WeakSet<object>()
const projectedCues = new WeakMap<object, Readonly<{ taskId: string; attemptCount: number; category: TaskGraphExecutionFailureCategory }>>()

function ownRecord(value: unknown): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return undefined
    const keys = Reflect.ownKeys(value), descriptors = Object.getOwnPropertyDescriptors(value)
    if (keys.some(key => typeof key !== "string")) return undefined
    const output = Object.create(null) as Record<string, unknown>
    for (const key of keys as string[]) {
      const descriptor = descriptors[key]
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return undefined
      output[key] = descriptor.value
    }
    return output
  } catch { return undefined }
}
function exactKeys(value: Record<string, unknown>, expected: string): boolean {
  return Object.keys(value).sort().join(",") === expected
}
function validId(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_ID_LENGTH }
function validAttempt(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0 }

export function isTaskGraphTerminalFailureCueCandidate(status: unknown, retry: unknown, failureReason: unknown): boolean {
  return retry === false && classifyCurrentTaskGraphExecutionFailure({ status, failureReason },
    { hasVerifiedReport: false, isNative: false }) === "execution_setup_unavailable"
}

export function taskGraphTerminalFailureCueReadbackMatches(current: LoadedGraph, prepared: PreparedGraphTransition,
  taskId: string, attemptCount: number): boolean {
  const task = current.tasks.get(taskId)
  return current.discoveryTurnEligibility === "ordinary" && current.rootTaskId === prepared.scope.rootTaskId
    && current.item?.id === prepared.itemId && current.item.revision === prepared.expectedRevision
    && current.state?.revision === prepared.expectedRevision && current.snapshot !== null
    && canonicalTaskGraphJson(current.snapshot) === canonicalTaskGraphJson(prepared.snapshot)
    && task?.id === taskId && task.status === "running" && task.attemptCount === attemptCount
}

/** Creates only the one safe cue whose source reason would otherwise be erased by verification normalization. */
export function createTaskGraphTerminalFailureCue(value: unknown): TaskGraphTerminalFailureCue | undefined {
  const row = ownRecord(value)
  if (!row || !exactKeys(row, SETUP_INPUT_KEYS) || row.status !== "failed" || row.retry !== false
    || row.turnEligibility !== "ordinary" || row.hasNative !== false || row.hasRepair !== false || !validAttempt(row.attemptCount)
    || !validId(row.userId) || !validId(row.sessionId) || !validId(row.turnId) || !validId(row.rootTaskId) || !validId(row.nodeKey) || !validId(row.taskId)) return undefined
  const templateId = row.templateId
  const validTemplate = templateId === "scout" && row.role === "scout" && row.taskType === "job_discovery"
    || templateId === "analyst" && row.role === "analyst" && row.taskType === "job_analysis"
  if (!validTemplate || !isTaskGraphTerminalFailureCueCandidate(row.status, row.retry, row.failureReason)) return undefined
  return { schemaVersion: TASK_GRAPH_TERMINAL_FAILURE_CUE_SCHEMA, userId: row.userId, sessionId: row.sessionId,
    turnId: row.turnId, rootTaskId: row.rootTaskId, nodeKey: row.nodeKey, taskId: row.taskId, attemptCount: row.attemptCount,
    category: "execution_setup_unavailable" }
}

/** Revalidates the durable JSON marker against the exact owner-scoped current row. */
export function parseTaskGraphTerminalFailureCue(value: unknown, expected: Scope): TaskGraphTerminalFailureCue | undefined {
  const row = ownRecord(value), scope = ownRecord(expected)
  if (!row || !scope || !exactKeys(row, CUE_KEYS) || !exactKeys(scope, "attemptCount,nodeKey,rootTaskId,sessionId,taskId,turnId,userId")
    || row.schemaVersion !== TASK_GRAPH_TERMINAL_FAILURE_CUE_SCHEMA || row.category !== "execution_setup_unavailable"
    || !validAttempt(row.attemptCount) || !validAttempt(scope.attemptCount)
    || !["userId", "sessionId", "turnId", "rootTaskId", "nodeKey", "taskId"].every(key => validId(row[key]) && row[key] === scope[key])
    || row.attemptCount !== scope.attemptCount) return undefined
  const parsed = row as unknown as TaskGraphTerminalFailureCue
  parsedCues.add(parsed)
  return parsed
}

/** Binds the parsed receipt to the exact fresh current-node object without exposing receipt fields. */
export function bindTaskGraphTerminalFailureCueProjection(node: object, cue: TaskGraphTerminalFailureCue): void {
  if (!node || typeof node !== "object" || !parsedCues.has(cue)) return
  projectedCues.set(node, { taskId: cue.taskId, attemptCount: cue.attemptCount, category: cue.category })
}

/** The canonical model-context parser accepts only the object produced by the owner-scoped current read. */
export function isBoundTaskGraphTerminalFailureCueProjection(value: unknown, expected: Readonly<{
  taskId: unknown; status: unknown; category: unknown;
}>): boolean {
  if (!value || typeof value !== "object") return false
  const proof = projectedCues.get(value)
  if (!proof || expected.status !== "failed" || expected.taskId !== proof.taskId || expected.category !== proof.category) return false
  const row = ownRecord(value)
  return Boolean(row && row.taskId === proof.taskId && row.status === "failed"
    && proof.category === "execution_setup_unavailable" && validAttempt(proof.attemptCount))
}
