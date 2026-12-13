import { isProxy } from "node:util/types"

import { parseSponsorshipObservationPublicFrame } from "./sponsorship-observation-contract.js"
import { validateRoleResult } from "./role-results.js"
import type { SponsorshipWaitObservation } from "../tools/coordination-types.js"

const MAX_CHILDREN = 2
const MAX_CANDIDATES = 20
const MAX_STRING_LENGTH = 256
const WAIT_TASK_BASE_KEYS = ["failureReason", "result", "role", "status", "taskId"] as const
const WAIT_TASK_EXTENDED_KEYS = [
  ...WAIT_TASK_BASE_KEYS,
  "attemptCount", "interruptRequestedAt", "leaseExpiresAt", "maxAttempts",
] as const

export type NestedScoutCandidateProjection = Readonly<{ jobId: string; source: string }>
export type NestedScoutChildProjection = Readonly<{
  taskId: string
  taskStatus: "completed"
  candidates: readonly NestedScoutCandidateProjection[]
  sponsorshipObservations?: readonly SponsorshipWaitObservation[]
}>
export type NestedScoutResultProjection =
  | Readonly<{ availability: "unavailable" }>
  | Readonly<{ availability: "available"; children: readonly NestedScoutChildProjection[] }>

const UNAVAILABLE: NestedScoutResultProjection = Object.freeze({ availability: "unavailable" })

/**
 * Projects only the expected completed direct Scout children from a wait result.
 * Stored child results must retain their completed wrapper and validated Scout
 * payload; core truncation, partial, and foreign results fail closed. Optional
 * sponsorship sidecars are projected only when their own closed shape is valid.
 */
export function projectNestedScoutResults(
  value: unknown,
  expectedChildTaskIds: readonly string[],
): NestedScoutResultProjection {
  try {
    const expectedIds = readExpectedIds(expectedChildTaskIds)
    if (!expectedIds) return UNAVAILABLE

    const taskValues = readTasks(value)
    if (!taskValues || taskValues.length !== expectedIds.length) return UNAVAILABLE

    const expected = new Set(expectedIds)
    const tasksById = new Map<string, Record<string, unknown>>()
    for (const taskValue of taskValues) {
      const task = waitTaskRecord(taskValue)
      if (!task || task.role !== "scout" || task.status !== "completed"
        || typeof task.taskId !== "string" || !expected.has(task.taskId) || tasksById.has(task.taskId)) {
        return UNAVAILABLE
      }
      tasksById.set(task.taskId, task)
    }
    if (tasksById.size !== expectedIds.length) return UNAVAILABLE

    const children: NestedScoutChildProjection[] = []
    let candidateTotal = 0
    for (const taskId of expectedIds) {
      const task = tasksById.get(taskId)
      if (!task) return UNAVAILABLE
      const wrapper = safeRecord(task.result)
      const wrapperCore = wrapper && Object.fromEntries(Object.entries(wrapper).filter(([key]) => key !== "sponsorshipObservations"))
      if (!wrapper || wrapper.status !== "completed" || !Object.hasOwn(wrapper, "structuredResult")
        || !safeJsonData(wrapperCore)) return UNAVAILABLE

      const result = validateRoleResult(wrapper.structuredResult, "scout")
      if (result.status !== "completed") return UNAVAILABLE
      candidateTotal += result.candidates.length
      if (candidateTotal > MAX_CANDIDATES) return UNAVAILABLE

      const sponsorshipObservations = readSponsorshipObservations(wrapper, result.candidates.map(candidate => candidate.jobId))

      const candidates = result.candidates.map(candidate => {
        if (!boundedString(candidate.jobId) || !boundedString(candidate.source)) throw new Error("nested_scout_string_out_of_bounds")
        return { jobId: candidate.jobId, source: candidate.source }
      })
      children.push({ taskId, taskStatus: "completed", candidates,
        ...(sponsorshipObservations ? { sponsorshipObservations } : {}) })
    }

    const sponsorshipFrames = new Map<string, string>()
    const conflictingSponsorshipJobs = new Set<string>()
    for (const child of children) for (const item of child.sponsorshipObservations ?? []) {
      const frame = JSON.stringify(item.observation), previous = sponsorshipFrames.get(item.jobId)
      if (previous !== undefined && previous !== frame) conflictingSponsorshipJobs.add(item.jobId)
      else sponsorshipFrames.set(item.jobId, frame)
    }
    return { availability: "available", children: children.map(child => {
      const observations = child.sponsorshipObservations?.filter(item => !conflictingSponsorshipJobs.has(item.jobId))
      return { taskId: child.taskId, taskStatus: child.taskStatus, candidates: child.candidates,
        ...(observations?.length ? { sponsorshipObservations: observations } : {}) }
    }) }
  } catch {
    return UNAVAILABLE
  }
}

function readSponsorshipObservations(value: Record<string, unknown>, candidateIds: readonly string[]): readonly SponsorshipWaitObservation[] | null | undefined {
  if (!Object.hasOwn(value, "sponsorshipObservations")) return undefined
  const rows = value.sponsorshipObservations
  if (!safeJsonData(rows) || !denseArray(rows, MAX_CANDIDATES) || rows.length !== candidateIds.length || rows.length === 0) return null
  const observations: SponsorshipWaitObservation[] = []
  const seen = new Set<string>()
  for (const [index, item] of rows.entries()) {
    const row = safeRecord(item)
    if (!row || Object.keys(row).sort().join(",") !== "guidance,jobId,observation,sourceRef"
      || row.jobId !== candidateIds[index] || typeof row.jobId !== "string" || seen.has(row.jobId)
      || row.sourceRef !== "saved_job_listing"
      || row.guidance !== SPONSORSHIP_WAIT_GUIDANCE) return null
    const observation = parseSponsorshipObservationPublicFrame(row.observation)
    if (!observation || observation.status === "explicit") return null
    seen.add(row.jobId)
    observations.push({ jobId: row.jobId, sourceRef: "saved_job_listing", observation, guidance: SPONSORSHIP_WAIT_GUIDANCE })
  }
  return observations
}

function readExpectedIds(value: readonly string[]): string[] | null {
  if (!denseArray(value, MAX_CHILDREN) || value.length < 1) return null
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!boundedString(item) || item.trim() !== item || seen.has(item)) return null
    ids.push(item)
    seen.add(item)
  }
  return ids
}

function readTasks(value: unknown): unknown[] | null {
  let tasks = value
  if (!Array.isArray(value)) {
    const envelope = safeRecord(value)
    if (!envelope || !Object.hasOwn(envelope, "tasks")) return null
    tasks = envelope.tasks
  }
  return denseArray(tasks, MAX_CHILDREN) ? tasks : null
}

function waitTaskRecord(value: unknown): Record<string, unknown> | null {
  const row = safeRecord(value)
  if (!row) return null
  const keys = Object.keys(row).sort().join(",")
  const baseKeys = [...WAIT_TASK_BASE_KEYS].sort().join(",")
  const extendedKeys = [...WAIT_TASK_EXTENDED_KEYS].sort().join(",")
  if (keys !== baseKeys && keys !== extendedKeys) return null
  if (keys === extendedKeys && (!isNonNegativeInteger(row.attemptCount) || !isPositiveInteger(row.maxAttempts)
    || !nullableString(row.leaseExpiresAt, MAX_STRING_LENGTH) || !nullableString(row.interruptRequestedAt, MAX_STRING_LENGTH))) return null
  if (!nullableString(row.failureReason, 500)) return null
  return row
}

function safeRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || isProxy(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") return null
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return null
    }
    return value as Record<string, unknown>
  } catch {
    return null
  }
}

function denseArray(value: unknown, maximum: number): value is unknown[] {
  if (!Array.isArray(value) || isProxy(value) || value.length > maximum) return false
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false
    const keys = Reflect.ownKeys(value)
    if (keys.length !== value.length + 1 || !keys.includes("length")) return false
    for (const key of keys) {
      if (key === "length") continue
      if (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length) return false
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return false
    }
    return true
  } catch {
    return false
  }
}

function safeJsonData(value: unknown, seen = new Set<object>(), depth = 0): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (typeof value !== "object" || isProxy(value) || depth > 32 || seen.has(value)) return false
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      if (!denseArray(value, 1_000)) return false
      return value.every(item => safeJsonData(item, seen, depth + 1))
    }
    const row = safeRecord(value)
    if (!row || Object.hasOwn(row, "$truncated")) return false
    return Object.values(row).every(item => safeJsonData(item, seen, depth + 1))
  } finally {
    seen.delete(value)
  }
}

function boundedString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_STRING_LENGTH
}

const SPONSORSHIP_WAIT_GUIDANCE = "Use owner-scoped jobs.get for this Job. Sponsorship interpretation remains unverified without an independent same-role, same-country review bound to the exact source." as const

function nullableString(value: unknown, maximumLength: number): boolean {
  return value === null || (typeof value === "string" && value.length <= maximumLength)
}

function isNonNegativeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function isPositiveInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 1
}
