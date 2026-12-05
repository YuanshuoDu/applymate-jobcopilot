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

export type FinalSponsorshipStatus = "supported" | "not_supported" | "unavailable"
export type FinalSponsorshipVerification = Readonly<{
  statuses: readonly FinalSponsorshipStatus[]
  labels: readonly string[]
  proofDigests: readonly string[]
}>

export type FinalSponsorshipDisplayRow = Readonly<{ label: string; status: FinalSponsorshipStatus }>
const FINAL_SPONSORSHIP_ROWS = Symbol("task_graph_final_sponsorship_rows")
type SummaryWithFinalSponsorship = TaskGraphFinalSummary & Readonly<{ [FINAL_SPONSORSHIP_ROWS]?: readonly FinalSponsorshipDisplayRow[] }>
type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type CurrentScout = Readonly<{ taskId: string; attempt: number; jobs: ReadonlySet<string> }>
type SponsorshipControl = NativeVerificationControlTask

export type FinalSponsorshipVerificationInput = Readonly<{
  client: Queryable
  scope: TaskGraphReadScope
  loaded: LoadedGraph
  graphRevision: number
  rootAttemptCount: number
}>

/** Reads only current sponsorship controls. Ordinary graphs return undefined before any private proof read. */
export async function readFinalSponsorshipVerification(input: FinalSponsorshipVerificationInput): Promise<FinalSponsorshipVerification | undefined> {
  if (!Number.isSafeInteger(input.graphRevision) || input.graphRevision < 1 || !Number.isSafeInteger(input.rootAttemptCount) || input.rootAttemptCount < 1) return undefined
  const scouts = currentScouts(input.loaded)
  const controls = await readSponsorshipControls(input.client, input.scope)
  if (controls.length === 0) return undefined
  const turn = await input.client.query(`SELECT turn."input" FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId"
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4
      AND turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6 AND turn."status" = 'in_progress'
      AND session."userId" = $3 FOR SHARE OF turn`,
  [input.scope.turnId, input.scope.sessionId, input.scope.userId, input.scope.rootTaskId, input.scope.turnLeaseOwner, input.scope.turnLeaseVersion])
  const country = turn.rows.length === 1 ? resolveRootTaskSponsorshipTargetCountry(row(turn.rows[0])?.input) : { status: "invalid" as const }
  const byJob = new Map<string, SponsorshipControl[]>()
  for (const item of controls) {
    const target = item.control.target
    if (target.kind !== "sponsorship_source") continue
    const list = byJob.get(target.jobId) ?? []
    list.push(item); byJob.set(target.jobId, list)
  }
  const statuses: FinalSponsorshipStatus[] = [], labels: string[] = [], proofDigests: string[] = []
  const orderedJobs = [...byJob].sort(([left], [right]) => left.localeCompare(right))
  for (const [index, [jobId, items]] of orderedJobs.entries()) {
    const item = items.length === 1 ? items[0] : undefined
    const target = item?.control.target
    const scout = target?.kind === "sponsorship_source" ? scouts.get(target.scoutTaskId) : undefined
    const currentCandidate = target?.kind === "sponsorship_source" && isCurrentSponsorshipCandidate(scout, target)
    let status: FinalSponsorshipStatus = "unavailable"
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
        }
      } catch { status = "unavailable" }
    }
    const labelProjection = await projectCurrentCandidateSponsorshipJobLabelWithClient(input.client, {
      ordinal: index + 1, userId: input.scope.userId, jobId, scout,
      target: target?.kind === "sponsorship_source" ? target : undefined,
      protectedIds: [input.scope.userId, input.scope.sessionId, input.scope.turnId, input.scope.rootTaskId,
        jobId, ...(item ? [item.taskId, target?.kind === "sponsorship_source" ? target.scoutTaskId : ""] : [])],
    })
    const label = labelProjection.label
    if (!label || !isSafeSponsorshipJobLabel(label)) throw new Error("task_graph_final_sponsorship_label_invalid")
    if (!labelProjection.available) { status = "unavailable"; reviewDigest = null }
    statuses.push(status)
    labels.push(label)
    proofDigests.push(privateProofDigest(input, jobId, item, country.status === "valid" ? country.sponsorshipTargetCountry.countryCode : null, status, reviewDigest, label))
  }
  return { statuses: Object.freeze(statuses), labels: Object.freeze(labels), proofDigests: Object.freeze(proofDigests) }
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
    || verification.statuses.length === 0 || verification.statuses.length > 8
    || verification.labels.length !== verification.statuses.length || verification.proofDigests.length !== verification.statuses.length
    || verification.statuses.some(status => !isFinalSponsorshipStatus(status))
    || verification.labels.some(label => !isSafeSponsorshipJobLabel(label))
    || verification.proofDigests.some(digest => typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(digest))) {
    throw new Error("task_graph_final_sponsorship_projection_invalid")
  }
  const next = { ...summary } as SummaryWithFinalSponsorship
  const rows = verification.statuses.map((status, index) => Object.freeze({ label: verification.labels[index] ?? "", status }))
  Object.defineProperty(next, FINAL_SPONSORSHIP_ROWS, { value: Object.freeze(rows), enumerable: false })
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

export function formatFinalSponsorshipStatuses(value: readonly FinalSponsorshipStatus[] | null | undefined): string | null {
  if (value === undefined) return null
  if (!value) return "Sponsorship review status unavailable (summary details are inconsistent)."
  const counts = { supported: 0, not_supported: 0, unavailable: 0 }
  for (const status of value) counts[status] += 1
  return `Sponsorship review status: supported ${counts.supported}, not supported ${counts.not_supported}, unavailable ${counts.unavailable}. Listing text only; not employer policy or eligibility.`
}

export function formatFinalSponsorshipRows(value: readonly FinalSponsorshipDisplayRow[] | null | undefined): readonly string[] {
  if (value === undefined) return []
  if (!value) return ["Per-job sponsorship review status unavailable (summary details are inconsistent)."]
  if (value.length === 0) return []
  if (value.length > 8 || !dense(value) || value.some(item => !item || typeof item !== "object"
    || Object.keys(item).sort().join(",") !== "label,status"
    || !isSafeSponsorshipJobLabel(item.label) || !isFinalSponsorshipStatus(item.status))) {
    return ["Per-job sponsorship review status unavailable (summary details are inconsistent)."]
  }
  return value.map(({ label, status }) => `${label}: ${status === "not_supported" ? "not supported" : status}`)
}

function currentScouts(loaded: LoadedGraph): Map<string, CurrentScout> {
  const result = new Map<string, CurrentScout>()
  for (const node of loaded.snapshot?.nodes ?? []) {
    const task = loaded.tasks.get(node.taskId)
    const attempt = task?.attemptCount
    if (!task || task.role !== "scout" || task.taskType !== "job_discovery" || task.status !== "completed" || typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) continue
    const structured = row(task.result)?.structuredResult
    try {
      const parsed = validateRoleResult(structured, "scout")
      result.set(task.id, { taskId: task.id, attempt, jobs: new Set(parsed.candidates.map(item => item.jobId)) })
    } catch { /* A current invalid Scout is unavailable to the private proof. */ }
  }
  return result
}

async function readSponsorshipControls(client: Queryable, scope: TaskGraphReadScope): Promise<SponsorshipControl[]> {
  const controls = await readNativeVerificationControlTasks(client, scope)
  return controls.filter(item => item.control.target.kind === "sponsorship_source")
}

function privateProofDigest(input: FinalSponsorshipVerificationInput, jobId: string, item: SponsorshipControl | undefined,
  countryCode: string | null, status: FinalSponsorshipStatus, reviewDigest: string | null, label: string): string {
  const target = item?.control.target
  return `sha256:${digestNativeVerificationValue({ schemaVersion: "agent-harness.v2.final-sponsorship-verification.v2",
    graphRevision: input.graphRevision, owner: input.scope, rootAttemptCount: input.rootAttemptCount, jobId, countryCode,
    status, reviewDigest, label, reviewerTaskId: item?.taskId ?? null, reviewerAttempt: item?.attemptCount ?? null,
    target: target?.kind === "sponsorship_source" ? target : null })}`
}

function row(value: unknown): Row | undefined {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Row : undefined
}

function dense(value: unknown): value is readonly unknown[] {
  return Array.isArray(value) && Reflect.ownKeys(value).length === value.length + 1
}

function isFinalSponsorshipStatus(value: unknown): value is FinalSponsorshipStatus {
  return value === "supported" || value === "not_supported" || value === "unavailable"
}
