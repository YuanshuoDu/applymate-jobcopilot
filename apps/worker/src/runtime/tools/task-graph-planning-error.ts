import { TASK_GRAPH_VERIFICATION_LIMITS } from "../planning/task-graph-verification.js"
import type { TaskGraphProposal } from "../planning/task-graph.js"
import type { TaskGraphObjectiveCoverageRejection } from "../planning/task-graph-objective-coverage.js"
import {
  takeTaskGraphRepairRetryFeedback,
  TASK_GRAPH_REPAIR_RETRY_EXHAUSTED,
  type TaskGraphRepairRetryFeedback,
} from "../subagents/task-graph-repair-retry-feedback.js"
import type { RepairRepetitionObserver } from "../subagents/task-graph-repair-repetition.js"

type SafePlanError = TaskGraphRepairRetryFeedback | Readonly<{
  code: string
  currentRevision?: number
  requirements?: readonly TaskGraphObjectiveCoverageRejection[]
}>

/** Reads only a bounded own data code; accessors and malformed errors stay generic. */
export function taskGraphPlanningErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, "code")
    return descriptor?.enumerable && "value" in descriptor && typeof descriptor.value === "string"
      && /^[a-z][a-z0-9_]{0,79}$/.test(descriptor.value) ? descriptor.value : undefined
  } catch { return undefined }
}

function safeCoverageRequirements(value: unknown): readonly TaskGraphObjectiveCoverageRejection[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < 1
      || value.length > TASK_GRAPH_VERIFICATION_LIMITS.maxCriteria || Reflect.ownKeys(value).length !== value.length + 1) return undefined
    const safe: TaskGraphObjectiveCoverageRejection[] = []
    for (let index = 0; index < value.length; index += 1) {
      const itemDescriptor = Object.getOwnPropertyDescriptor(value, String(index))
      const item = itemDescriptor?.enumerable && "value" in itemDescriptor ? itemDescriptor.value : undefined
      const row = dataRecord(item), kind = row?.kind
      const role = kind === "candidate_count_gte" ? "scout" : kind === "finding_count_gte" ? "analyst" : undefined
      if (!role || !row || Object.keys(row).sort().join(",") !== "id,kind,minimum,role" || typeof row.id !== "string"
        || !/^[a-z][a-z0-9._-]{0,63}$/.test(row.id) || row.role !== role
        || !Number.isSafeInteger(row.minimum) || typeof row.minimum !== "number" || row.minimum < 1
        || row.minimum > TASK_GRAPH_VERIFICATION_LIMITS.maxItems) return undefined
      const rejection = kind === "candidate_count_gte"
        ? { id: row.id, kind: "candidate_count_gte" as const, role: "scout" as const, minimum: row.minimum }
        : { id: row.id, kind: "finding_count_gte" as const, role: "analyst" as const, minimum: row.minimum }
      safe.push(rejection)
    }
    return safe
  } catch { return undefined }
}

function dataRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return undefined
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") return undefined
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) return undefined
      result[key] = descriptor.value
    }
    return result
  } catch { return undefined }
}

/** Projects the exhausted-repair witness or the existing narrow plan error DTOs. */
export function projectTaskGraphPlanningError(
  error: unknown, code: string, proposal: TaskGraphProposal, observe?: RepairRepetitionObserver,
  allowIndependentWaves = false,
): SafePlanError {
  if (code === TASK_GRAPH_REPAIR_RETRY_EXHAUSTED) return takeTaskGraphRepairRetryFeedback(error, proposal, observe, allowIndependentWaves)
  if (!error || typeof error !== "object") return { code }
  if (code === "task_graph_objective_coverage_incomplete") {
    let descriptor: PropertyDescriptor | undefined
    try { descriptor = Object.getOwnPropertyDescriptor(error, "requirements") } catch { return { code } }
    const requirements = descriptor?.enumerable && "value" in descriptor ? safeCoverageRequirements(descriptor.value) : undefined
    return requirements ? { code, requirements } : { code }
  }
  if (code !== "revision_mismatch" && code !== "task_graph_revision_mismatch") return { code }
  let descriptor: PropertyDescriptor | undefined
  try { descriptor = Object.getOwnPropertyDescriptor(error, "currentRevision") } catch { return { code } }
  const currentRevision = descriptor?.enumerable && "value" in descriptor ? descriptor.value : undefined
  return Number.isSafeInteger(currentRevision) && typeof currentRevision === "number" && currentRevision >= 0
    ? { code, currentRevision } : { code }
}
