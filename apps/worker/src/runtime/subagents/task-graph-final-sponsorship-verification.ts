import type pg from "pg"
import { digestNativeVerificationValue } from "./native-verification-contract.js"
import { readNativeVerificationControlTasks, type NativeVerificationControlTask } from "./native-verification-pg-request.js"
import { readCurrentSponsorshipReviewWithClient } from "./sponsorship-review-current-reader.js"
import { resolveRootTaskSponsorshipTargetCountry } from "../context/root-task-objective.js"
import { validateRoleResult } from "./role-results.js"
import { isCurrentSponsorshipCandidate, isSafeSponsorshipJobLabel,
  projectCurrentCandidateSponsorshipJobLabelWithClient } from "./task-graph-final-sponsorship-label.js"
import type { TaskGraphReadScope } from "./task-graph-command-port.js"
import type { LoadedGraph } from "./task-graph-pg-state.js"
import type { TaskGraphFinalSummary } from "./task-graph-final-summary.js"

export type FinalSponsorshipStatus = "supported" | "not_supported" | "inconclusive" | "not_checked" | "unavailable"
export type FinalSponsorshipVerification = Readonly<{
  statuses: readonly FinalSponsorshipStatus[]
  labels: readonly string[]
  proofDigests: readonly string[]
  omittedCount: number
}>

export type FinalSponsorshipDisplayRow = Readonly<{ label: string; status: FinalSponsorshipStatus }>
const FINAL_SPONSORSHIP_ROWS = Symbol("task_graph_final_sponsorship_rows")
const FINAL_SPONSORSHIP_OMITTED_COUNT = Symbol("task_graph_final_sponsorship_omitted_count")
type SummaryWithFinalSponsorship = TaskGraphFinalSummary & Readonly<{ [FINAL_SPONSORSHIP_ROWS]?: readonly FinalSponsorshipDisplayRow[]; [FINAL_SPONSORSHIP_OMITTED_COUNT]?: number }>
type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type CurrentScout = Readonly<{ taskId: string; attempt: number; jobs: ReadonlySet<string>; resultDigest: string }>
type SponsorshipControl = NativeVerificationControlTask
const MAX_DISPLAYED_SPONSORSHIP_JOBS = 8

export type FinalSponsorshipVerificationInput = Readonly<{
  client: Queryable
  scope: TaskGraphReadScope
  loaded: LoadedGraph
  graphRevision: number
  rootAttemptCount: number
  applicableTaskIds: ReadonlySet<string>
}>

/** Reads only current sponsorship controls. Ordinary graphs return undefined before any private proof read. */
export async function readFinalSponsorshipVerification(input: FinalSponsorshipVerificationInput): Promise<FinalSponsorshipVerification | undefined> {
  if (!Number.isSafeInteger(input.graphRevision) || input.graphRevision < 1 || !Number.isSafeInteger(input.rootAttemptCount) || input.rootAttemptCount < 1) return undefined
  const scouts = currentScouts(input.loaded, input.applicableTaskIds)
  const controls = await readSponsorshipControls(input.client, input.scope)
  if (controls.length === 0) return undefined
  const turn = await input.client.query(`SELECT turn."input" FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId"
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4
      AND turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6 AND turn."status" = 'in_progress'
      AND session."userId" = $3 FOR SHARE OF turn`,
  [input.scope.turnId, input.scope.sessionId, input.scope.userId, input.scope.rootTaskId, input.scope.turnLeaseOwner, input.scope.turnLeaseVersion])
  if (turn.rows.length !== 1) return undefined
  const country = resolveRootTaskSponsorshipTargetCountry(row(turn.rows[0])?.input)
  const byJob = new Map<string, SponsorshipControl[]>()
  for (const item of controls.filter(control => !isProvenStaleSponsorshipControl(control, input))) {
    const target = item.control.target
    if (target.kind !== "sponsorship_source") continue
    const list = byJob.get(target.jobId) ?? []
    list.push(item); byJob.set(target.jobId, list)
  }
  const candidatesByJob = new Map<string, CurrentScout[]>()
  for (const scout of scouts.values()) for (const jobId of scout.jobs) {
    const sources = candidatesByJob.get(jobId) ?? []
    sources.push(scout); candidatesByJob.set(jobId, sources)
  }
  const statuses: FinalSponsorshipStatus[] = [], labels: string[] = [], proofDigests: string[] = []
  const jobIds = new Set([...byJob.keys(), ...candidatesByJob.keys()])
  const orderedJobs = [...jobIds].sort(compareText)
  const displayCount = Math.min(orderedJobs.length, MAX_DISPLAYED_SPONSORSHIP_JOBS)
  for (const [index, jobId] of orderedJobs.entries()) {
    const items = byJob.get(jobId) ?? []
    const candidateSources = (candidatesByJob.get(jobId) ?? []).sort((left, right) => compareText(left.taskId, right.taskId))
    const item = items.length === 1 ? items[0] : undefined
    const target = item?.control.target
    const sourceTarget = target?.kind === "sponsorship_source" ? target : undefined
    const targetScout = sourceTarget ? scouts.get(sourceTarget.scoutTaskId) : undefined
    const currentCandidate = sourceTarget !== undefined && isCurrentSponsorshipCandidate(targetScout, sourceTarget)
    const scout = currentCandidate ? targetScout : candidateSources[0]
    const labelTarget = scout ? { scoutTaskId: scout.taskId, scoutAttempt: scout.attempt, jobId } : sourceTarget
    let status: FinalSponsorshipStatus = items.length === 0 && candidateSources.length > 0 ? "not_checked" : "unavailable"
    let reviewDigest: string | null = null
    if (item && target?.kind === "sponsorship_source" && country.status === "valid"
      && target.targetCountryCode === country.sponsorshipTargetCountry.countryCode
      && target.rootAttemptCount === input.rootAttemptCount && currentCandidate) {
      try {
        const review = await readCurrentSponsorshipReviewWithClient(input.client, {
          scope: input.scope, reviewerTaskId: item.taskId, rootAttemptCount: input.rootAttemptCount,
          targetCountryCode: target.targetCountryCode,
        })
        const observation = review?.observation
        if (observation?.status === "explicit" && observation.claim.scope === "same_role"
          && observation.claim.countryCode === target.targetCountryCode) {
          reviewDigest = digestNativeVerificationValue(observation)
          status = observation.claim.polarity === "available" ? "supported" : "not_supported"
        } else if (observation && (observation.status === "inconclusive" || observation.status === "not_checked" || observation.status === "unavailable")) {
          reviewDigest = digestNativeVerificationValue(observation)
          status = observation.status
        }
      } catch { status = "unavailable" }
    }
    let label: string | null = null
    if (index < displayCount) {
      const labelProjection = await projectCurrentCandidateSponsorshipJobLabelWithClient(input.client, {
        ordinal: index + 1, userId: input.scope.userId, jobId, scout,
        target: labelTarget,
        protectedIds: [input.scope.userId, input.scope.sessionId, input.scope.turnId, input.scope.rootTaskId,
          jobId, ...items.flatMap(control => control.control.target.kind === "sponsorship_source"
            ? [control.taskId, control.control.target.scoutTaskId] : [control.taskId]), ...candidateSources.map(source => source.taskId)],
      })
      label = labelProjection.label
      if (!label || !isSafeSponsorshipJobLabel(label)) throw new Error("task_graph_final_sponsorship_label_invalid")
      if (!labelProjection.available) { status = "unavailable"; reviewDigest = null }
      statuses.push(status)
      labels.push(label)
    }
    proofDigests.push(privateProofDigest(input, jobId, items, candidateSources,
      country.status === "valid" ? country.sponsorshipTargetCountry.countryCode : null, status, reviewDigest, label))
  }
  return { statuses: Object.freeze(statuses), labels: Object.freeze(labels), proofDigests: Object.freeze(proofDigests),
    omittedCount: Math.max(0, orderedJobs.length - displayCount) }
}

export async function hasFinalSponsorshipControls(client: Queryable, scope: TaskGraphReadScope): Promise<boolean> {
  const result = await client.query(`SELECT 1 FROM "sub_agent_tasks" AS task
    JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
    WHERE task."sessionId" = $1 AND task."turnId" = $2 AND task."rootTaskId" = $3 AND task."parentTaskId" = $3
      AND task."role" = 'auditor' AND task."taskType" = 'native_verification'
      AND task."expectedOutputSchema"->'target'->>'kind' = 'sponsorship_source'
      AND session."userId" = $4 AND session."status" NOT IN ('aborted', 'archived')
      AND turn."userId" = $4 AND turn."rootTaskId" = $3 LIMIT 1 FOR SHARE OF task`,
  [scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId])
  return result.rows.length === 1
}

/** Carries bounded owner-scoped labels and fixed statuses on a non-JSON symbol. */
export function withFinalSponsorshipStatuses(summary: TaskGraphFinalSummary, verification?: FinalSponsorshipVerification): TaskGraphFinalSummary {
  if (!verification) return summary
  if (!dense(verification.statuses) || !dense(verification.labels) || !dense(verification.proofDigests)
    || !Number.isSafeInteger(verification.omittedCount) || verification.omittedCount < 0
    || verification.statuses.length !== Math.min(verification.proofDigests.length, MAX_DISPLAYED_SPONSORSHIP_JOBS)
    || verification.labels.length !== verification.statuses.length || verification.proofDigests.length !== verification.statuses.length
      + verification.omittedCount
    || verification.statuses.some(status => !isFinalSponsorshipStatus(status))
    || verification.labels.some(label => !isSafeSponsorshipJobLabel(label))
    || verification.proofDigests.some(digest => typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(digest))) {
    throw new Error("task_graph_final_sponsorship_projection_invalid")
  }
  const next = { ...summary } as SummaryWithFinalSponsorship
  const rows = verification.statuses.map((status, index) => Object.freeze({ label: verification.labels[index] ?? "", status }))
  Object.defineProperty(next, FINAL_SPONSORSHIP_ROWS, { value: Object.freeze(rows), enumerable: false })
  Object.defineProperty(next, FINAL_SPONSORSHIP_OMITTED_COUNT, { value: verification.omittedCount, enumerable: false })
  return next
}

export function readFinalSponsorshipStatuses(summary: TaskGraphFinalSummary): readonly FinalSponsorshipStatus[] | null | undefined {
  const rows = readFinalSponsorshipRows(summary)
  return rows === undefined ? undefined : rows === null ? null : rows.map(row => row.status)
}

export function readFinalSponsorshipRows(summary: TaskGraphFinalSummary): readonly FinalSponsorshipDisplayRow[] | null | undefined {
  const value = (summary as SummaryWithFinalSponsorship)?.[FINAL_SPONSORSHIP_ROWS]
  if (value === undefined) return undefined
  if (!dense(value)) return null
  const rows: FinalSponsorshipDisplayRow[] = []
  for (const item of value) {
    if (!item || typeof item !== "object" || Object.keys(item).sort().join(",") !== "label,status"
      || !isSafeSponsorshipJobLabel(item.label) || !isFinalSponsorshipStatus(item.status)) return null
    rows.push(item)
  }
  return Object.freeze(rows)
}

export function readFinalSponsorshipOmittedCount(summary: TaskGraphFinalSummary): number | null | undefined {
  const value = (summary as SummaryWithFinalSponsorship)?.[FINAL_SPONSORSHIP_OMITTED_COUNT]
  if (value === undefined) return undefined
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function formatFinalSponsorshipStatuses(value: readonly FinalSponsorshipStatus[] | null | undefined,
  omittedCount: number | null | undefined = 0): string | null {
  if (value === undefined) return null
  if (!value) return "Sponsorship review status unavailable (summary details are inconsistent)."
  if (omittedCount === null || omittedCount !== undefined && (!Number.isSafeInteger(omittedCount) || omittedCount < 0)) {
    return "Sponsorship review status unavailable (summary details are inconsistent)."
  }
  if (omittedCount && value.length !== MAX_DISPLAYED_SPONSORSHIP_JOBS) return "Sponsorship review status unavailable (summary details are inconsistent)."
  if (value.length === 0 && omittedCount === 0) return null
  if (value.length > MAX_DISPLAYED_SPONSORSHIP_JOBS) return "Sponsorship review status unavailable (summary details are inconsistent)."
  const counts = { supported: 0, not_supported: 0, inconclusive: 0, not_checked: 0, unavailable: 0 }
  for (const status of value) counts[status] += 1
  const omission = omittedCount ? ` Per-job display is limited to ${MAX_DISPLAYED_SPONSORSHIP_JOBS} rows; ${omittedCount} additional ${omittedCount === 1 ? "job has" : "jobs have"} no displayed status.` : ""
  return `Sponsorship review status: supported ${counts.supported}, not supported ${counts.not_supported}, inconclusive ${counts.inconclusive}, not checked ${counts.not_checked}, unavailable ${counts.unavailable}. Listing text only; not employer policy or eligibility.${omission}`
}

export function formatFinalSponsorshipRows(value: readonly FinalSponsorshipDisplayRow[] | null | undefined): readonly string[] {
  if (value === undefined) return []
  if (!value) return ["Per-job sponsorship review status unavailable (summary details are inconsistent)."]
  if (value.length === 0) return []
  if (value.length > MAX_DISPLAYED_SPONSORSHIP_JOBS || !dense(value) || value.some(item => !item || typeof item !== "object"
    || Object.keys(item).sort().join(",") !== "label,status"
    || !isSafeSponsorshipJobLabel(item.label) || !isFinalSponsorshipStatus(item.status))) {
    return ["Per-job sponsorship review status unavailable (summary details are inconsistent)."]
  }
  return value.map(({ label, status }) => `${label}: ${status === "not_supported" ? "not supported" : status === "not_checked" ? "not checked" : status}`)
}

function currentScouts(loaded: LoadedGraph, applicableTaskIds: ReadonlySet<string>): Map<string, CurrentScout> {
  const result = new Map<string, CurrentScout>()
  for (const node of loaded.snapshot?.nodes ?? []) {
    if (!applicableTaskIds.has(node.taskId)) continue
    const task = loaded.tasks.get(node.taskId)
    const attempt = task?.attemptCount
    if (!task || task.role !== "scout" || task.taskType !== "job_discovery" || task.status !== "completed" || typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) continue
    const structured = row(task.result)?.structuredResult
    try {
      const parsed = validateRoleResult(structured, "scout")
      result.set(task.id, { taskId: task.id, attempt, jobs: new Set(parsed.candidates.map(item => item.jobId)),
        resultDigest: digestNativeVerificationValue(structured) })
    } catch { /* A current invalid Scout is unavailable to the private proof. */ }
  }
  return result
}

function isProvenStaleSponsorshipControl(control: SponsorshipControl, input: FinalSponsorshipVerificationInput): boolean {
  const target = control.control.target
  if (target.kind !== "sponsorship_source") return false
  if (target.rootAttemptCount < input.rootAttemptCount) return true
  const node = input.loaded.snapshot?.nodes.find(candidate => candidate.taskId === target.scoutTaskId)
  const task = input.loaded.tasks.get(target.scoutTaskId)
  if (!node || node.taskId !== target.scoutTaskId || node.templateId !== "scout" || !task || task.id !== target.scoutTaskId
    || task.role !== "scout" || task.taskType !== "job_discovery") return false
  if (!input.applicableTaskIds.has(target.scoutTaskId)) return true
  return Number.isSafeInteger(task.attemptCount) && Number(task.attemptCount) > target.scoutAttempt
}

async function readSponsorshipControls(client: Queryable, scope: TaskGraphReadScope): Promise<SponsorshipControl[]> {
  const controls = await readNativeVerificationControlTasks(client, scope)
  return controls.filter(item => item.control.target.kind === "sponsorship_source")
}

function privateProofDigest(input: FinalSponsorshipVerificationInput, jobId: string, items: readonly SponsorshipControl[],
  candidates: readonly CurrentScout[], countryCode: string | null, status: FinalSponsorshipStatus, reviewDigest: string | null, label: string | null): string {
  return `sha256:${digestNativeVerificationValue({ schemaVersion: "agent-harness.v2.final-sponsorship-verification.v3",
    graphRevision: input.graphRevision, owner: input.scope, rootAttemptCount: input.rootAttemptCount, jobId, countryCode,
    status, reviewDigest, label, reviewers: items.map(item => ({ taskId: item.taskId, attempt: item.attemptCount, target: item.control.target }))
      .sort((left, right) => compareText(left.taskId, right.taskId)),
    candidates: candidates.map(source => ({ taskId: source.taskId, attempt: source.attempt, resultDigest: source.resultDigest })) })}`
}

function compareText(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0 }

function row(value: unknown): Row | undefined {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Row : undefined
}

function dense(value: unknown): value is readonly unknown[] {
  return Array.isArray(value) && Reflect.ownKeys(value).length === value.length + 1
}

function isFinalSponsorshipStatus(value: unknown): value is FinalSponsorshipStatus {
  return value === "supported" || value === "not_supported" || value === "inconclusive" || value === "not_checked" || value === "unavailable"
}
