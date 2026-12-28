import { Buffer } from "node:buffer"
import type pg from "pg"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { redactSensitiveValue } from "@jobcopilot/shared"
import { isCanonicalJobId } from "../tools/job-read-output-redaction.js"
import type { CoordinationTaskView, SponsorshipWaitObservation } from "../tools/coordination-types.js"
import { parseSponsorshipObservationPublicFrame } from "./sponsorship-observation-contract.js"
import { readSponsorshipWaitObservationsWithClient } from "./sponsorship-observation-binder.js"
import { safeSubagentWaitJson } from "./subagent-wait-structural-ids.js"

export const SPONSORSHIP_WAIT_RESULT_MAX_BYTES = 6_144
export const SPONSORSHIP_WAIT_OUTCOME_MAX_BYTES = 16_384
const GUIDANCE = "Use owner-scoped jobs.get for this Job. Sponsorship interpretation remains unverified without an independent same-role, same-country review bound to the exact source."
const MAX_OBSERVATIONS = 50
const LEGACY_RESULT_MAX_BYTES = 512

type Row = Record<string, unknown>
type Queryable = Pick<pg.PoolClient, "query">
type SponsorshipWaitTask = Pick<CoordinationTaskView, "id" | "userId" | "sessionId" | "turnId" | "rootTaskId" | "parentTaskId" | "role" | "taskType" | "status" | "attemptCount" | "context" | "result">
export type DurableWaitSponsorshipObservation = Readonly<{ taskId: string; observations: readonly SponsorshipWaitObservation[] }>

function plainRecord(value: unknown): Row | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try {
    const prototype = Object.getPrototypeOf(value)
    const descriptors = Object.getOwnPropertyDescriptors(value)
    return (prototype === Object.prototype || prototype === null)
      && Object.getOwnPropertySymbols(value).length === 0
      && Object.getOwnPropertyNames(value).length === Object.keys(value).length
      && Object.values(descriptors).every(item => item.enumerable && "value" in item)
      ? value as Row : undefined
  } catch { return undefined }
}

function jsonBytes(value: unknown): number | undefined {
  try { return Buffer.byteLength(JSON.stringify(value), "utf8") } catch { return undefined }
}

function exactObservationList(value: unknown): readonly SponsorshipWaitObservation[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_OBSERVATIONS) return undefined
  const keys = Reflect.ownKeys(value)
  if (keys.length !== value.length + 1 || keys.some(key => key !== "length" && (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key)))) return undefined
  const observations: SponsorshipWaitObservation[] = []
  const ids = new Set<string>()
  for (const candidate of value) {
    const row = plainRecord(candidate)
    if (!row || Object.keys(row).sort().join(",") !== "guidance,jobId,observation,sourceRef"
      || typeof row.jobId !== "string" || !isCanonicalJobId(row.jobId) || ids.has(row.jobId)
      || row.sourceRef !== "saved_job_listing" || row.guidance !== GUIDANCE) return undefined
    const observation = parseSponsorshipObservationPublicFrame(row.observation)
    if (!observation || observation.status === "explicit") return undefined
    ids.add(row.jobId)
    observations.push({ jobId: row.jobId, sourceRef: "saved_job_listing", observation, guidance: GUIDANCE })
  }
  return observations
}

function parseStoredObservations(value: unknown): readonly SponsorshipWaitObservation[] | undefined {
  const row = plainRecord(typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value)
  return row && Object.hasOwn(row, "sponsorshipObservations") ? exactObservationList(row.sponsorshipObservations) : undefined
}

/** Removes untrusted task-provided status metadata before any wait projection. */
export function stripSponsorshipWaitObservations(value: unknown, depth = 0, seen = new Set<object>()): unknown {
  if (typeof value === "string" && /^[\[{]/.test(value.trim())) {
    try {
      const parsed = JSON.parse(value) as unknown
      if (hasSponsorshipObservationKey(parsed)) return JSON.stringify(stripSponsorshipWaitObservations(parsed, depth, seen))
    } catch { /* ordinary text remains unchanged */ }
    return value
  }
  if (!value || typeof value !== "object") return value
  if (depth === 0 && !hasSponsorshipObservationKey(value)) return value
  if (depth > 32 || seen.has(value)) return "[TRUNCATED]"
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map(entry => stripSponsorshipWaitObservations(entry, depth + 1, seen))
    const row = plainRecord(value)
    if (!row) return null
    const safe: Row = {}
    for (const [key, child] of Object.entries(row)) {
      if (key.toLowerCase() === "sponsorshipobservations") continue
      safe[key] = stripSponsorshipWaitObservations(child, depth + 1, seen)
    }
    return safe
  } finally {
    seen.delete(value)
  }
}

function hasSponsorshipObservationKey(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value === "string") {
    if (!value.includes("sponsorshipObservations")) return false
    try { return hasSponsorshipObservationKey(JSON.parse(value) as unknown, seen) } catch { return false }
  }
  if (!value || typeof value !== "object" || seen.has(value)) return false
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.some(item => hasSponsorshipObservationKey(item, seen))
    const row = plainRecord(value)
    return !!row && Object.entries(row).some(([key, child]) => key.toLowerCase() === "sponsorshipobservations"
      || hasSponsorshipObservationKey(child, seen))
  } finally { seen.delete(value) }
}

/** Calls the source binder sequentially; the binder owns its SQL savepoint and rollback. */
export async function readDurableSponsorshipWaitObservations(
  client: Queryable,
  value: unknown,
): Promise<readonly SponsorshipWaitObservation[] | undefined> {
  const task = coordinationTask(value)
  if (!task || task.role !== "scout" || task.taskType !== "job_discovery" || task.status !== "completed"
    || !task.turnId || !task.rootTaskId || !task.parentTaskId || task.context === null || task.result === null || task.result === undefined) return undefined
  try {
    const observations = await readSponsorshipWaitObservationsWithClient(client, task)
    return exactObservationList(observations)
  } catch {
    return undefined
  }
}

function coordinationTask(value: unknown): SponsorshipWaitTask | undefined {
  const row = plainRecord(value)
  const required = ["id", "userId", "sessionId", "turnId", "rootTaskId", "parentTaskId", "role", "taskType", "status"]
  if (!row || !required.every(key => typeof row[key] === "string" && (row[key] as string).trim())
    || !Number.isSafeInteger(row.attemptCount) || Number(row.attemptCount) < 1) return undefined
  return row as SponsorshipWaitTask
}

/** Enriches completed matched Scout targets in target order, with at most one reader at a time. */
export async function readMatchedDurableSponsorshipWaitObservations(client: Queryable, targets: readonly Row[], matchedIds: readonly string[]): Promise<DurableWaitSponsorshipObservation[]> {
  const byId = new Map(targets.map(target => [typeof target.id === "string" ? target.id : "", target]))
  const result: DurableWaitSponsorshipObservation[] = []
  for (const taskId of matchedIds) {
    const row = byId.get(taskId)
    if (!row || row.status !== "completed" || row.role !== "scout" || row.taskType !== "job_discovery") continue
    const observations = await readDurableSponsorshipWaitObservations(client, row)
    if (observations) result.push({ taskId, observations })
  }
  return result
}

export async function persistMatchedSponsorshipWaitOutcome(client: Queryable, value: unknown, targets: readonly Row[], matchedIds: readonly string[]): Promise<unknown> {
  const observations = await readMatchedDurableSponsorshipWaitObservations(client, targets, matchedIds)
  return persistSponsorshipWaitOutcome(value, observations) ?? value
}

/** Reads only authenticated archived sidecars for tasks still completed, matched, and ordinary Scout. */
export function readMatchedPersistedSponsorshipWaitObservations(archivedTasks: readonly unknown[], targets: readonly Row[], matchedIds: readonly string[]): DurableWaitSponsorshipObservation[] {
  const byId = new Map(targets.map(target => [typeof target.id === "string" ? target.id : "", target]))
  const matched = new Set(matchedIds), result: DurableWaitSponsorshipObservation[] = []
  for (const value of archivedTasks) {
    const task = plainRecord(value), id = typeof task?.taskId === "string" ? task.taskId : "", target = byId.get(id)
    if (!task || !target || !matched.has(id) || task.status !== "completed" || target.status !== "completed"
      || task.role !== "scout" || target.role !== "scout" || target.taskType !== "job_discovery") continue
    const observations = parseStoredObservations(task.result)
    if (observations) result.push({ taskId: id, observations })
  }
  return result
}

/** Adds only caller-verified closed frames to an already-redacted result. */
export function persistSponsorshipWaitObservations(
  value: unknown,
  observations: readonly SponsorshipWaitObservation[] | undefined,
  maxBytes = SPONSORSHIP_WAIT_RESULT_MAX_BYTES,
): RepositoryJsonValue | undefined {
  const frames = exactObservationList(observations)
  const row = plainRecord(stripSponsorshipWaitObservations(value))
  if (!frames || !row || !Number.isSafeInteger(maxBytes) || maxBytes < 1) return undefined
  const sponsorshipObservations = frames.map(frame => ({ ...frame, observation: { ...frame.observation } }))
  const result = { ...row, sponsorshipObservations }
  const bytes = jsonBytes(result)
  return bytes !== undefined && bytes <= maxBytes ? result as RepositoryJsonValue : undefined
}

/** Rehydrates frames only from an authenticated persisted wait outcome. */
export function rehydratePersistedSponsorshipWaitResult(
  value: unknown,
  maxBytes = SPONSORSHIP_WAIT_RESULT_MAX_BYTES,
): RepositoryJsonValue | undefined {
  const observations = parseStoredObservations(value)
  if (!observations) return undefined
  const stripped = stripSponsorshipWaitObservations(value)
  const safe = safeSubagentWaitJson(stripped, LEGACY_RESULT_MAX_BYTES)
  return persistSponsorshipWaitObservations(safe, observations, maxBytes)
}

/** Restores verified status after the generic wait sanitizer, preserving the 16 KiB outcome cap. */
export function persistSponsorshipWaitOutcome(
  value: unknown,
  taskObservations: readonly DurableWaitSponsorshipObservation[],
  maxBytes = SPONSORSHIP_WAIT_OUTCOME_MAX_BYTES,
): RepositoryJsonValue | undefined {
  const outer = plainRecord(value)
  if (!outer || !Array.isArray(taskObservations) || !Number.isSafeInteger(maxBytes) || maxBytes < 1) return undefined
  if (taskObservations.some(item => !item || typeof item.taskId !== "string" || !item.taskId.trim()
    || !exactObservationList(item.observations)) || new Set(taskObservations.map(item => item.taskId)).size !== taskObservations.length) return undefined
  const outcome = plainRecord(outer.outcome) ?? outer
  if (!Array.isArray(outcome.tasks)) return undefined
  const byTask = new Map(taskObservations.map(item => [item.taskId, item.observations]))
  const tasks = outcome.tasks.map(taskValue => {
    const task = plainRecord(taskValue)
    if (!task || typeof task.taskId !== "string") return taskValue
    const observations = byTask.get(task.taskId)
    if (!observations) return taskValue
    const result = persistSponsorshipWaitObservations(task.result, observations)
    return result ? { ...task, result } : taskValue
  })
  const nextOutcome = { ...outcome, tasks }
  const next = Object.hasOwn(outer, "outcome") ? { ...outer, outcome: nextOutcome } : nextOutcome
  const bytes = jsonBytes(next)
  return bytes !== undefined && bytes <= maxBytes ? next as RepositoryJsonValue : undefined
}

export function persistPreparedSponsorshipWaitOutcome<T extends { readonly value: object }>(
  prepared: T | null,
  observations: readonly DurableWaitSponsorshipObservation[],
): T | null {
  if (!prepared || observations.length === 0) return prepared
  const value = persistSponsorshipWaitOutcome(prepared.value, observations)
  return value ? { ...prepared, value } as T : prepared
}

/** Parses closed frames from one completed wait task result for Root replay. */
export function persistedSponsorshipWaitObservations(value: unknown): readonly SponsorshipWaitObservation[] | undefined {
  return parseStoredObservations(value)
}
