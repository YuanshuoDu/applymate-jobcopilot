import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import type pg from "pg"
import { jobSourceMaterialDigest } from "../tools/job-source-proof.js"
import { createPostgresReadToolDataSource } from "../tools/read-data-source.js"
import { isCanonicalJobId } from "../tools/job-read-output-redaction.js"
import type { CoordinationTaskView } from "../tools/coordination-types.js"
import { SPONSORSHIP_OBSERVATION_SCHEMA, parseSponsorshipObservation, sponsorshipRoleDigest,
  type SponsorshipObservation, type SponsorshipObservationBinding } from "./sponsorship-observation-contract.js"
import { loadTaskGraphSponsorshipReceipts, type TaskGraphVerificationReceipts } from "./task-graph-pg-verification-receipts.js"
import { archivedSponsorshipJobGetByteCount, exactSponsorshipRecord, readSponsorshipSourceProofWithClient,
  sponsorshipReceiptPairs, type SponsorshipCandidate, type SponsorshipReceipt, type VerifiedSponsorshipSource } from "./sponsorship-source-proof-reader.js"
import type { TaskGraphVerificationScope } from "./task-graph-pg-verification-receipt-validation.js"
import { validateRoleResult } from "./role-results.js"

type Row = Record<string, unknown>
type Queryable = Pick<pg.PoolClient, "query">
export type SponsorshipCandidateSourceTask = Pick<CoordinationTaskView,
  "id" | "userId" | "sessionId" | "turnId" | "rootTaskId" | "parentTaskId" | "role" | "taskType" | "status" | "attemptCount" | "context" | "result">
export type BoundSponsorshipObservation = Readonly<{ jobId: string; observation: SponsorshipObservation }>
type CandidateResolution = Readonly<{ jobId: string; candidate: SponsorshipCandidate; status: "not_checked" }>
  | Readonly<{ jobId: string; candidate: SponsorshipCandidate; status: "unavailable"; reason: Extract<SponsorshipObservation, { status: "unavailable" }>["reason"]; receiptDigest: string | null }>
  | Readonly<{ jobId: string; candidate: SponsorshipCandidate; status: "verified"; receiptDigest: string; source: VerifiedSponsorshipSource; scoutResultDigest: string }>
const MAX_EXCERPT_BYTES = 1024
const MAX_CANDIDATES = 50
const MAX_ARCHIVED_BYTES_PER_READ = 2 * 1024 * 1024

function record(value: unknown): Row | undefined {
  if (typeof value === "string") { try { return record(JSON.parse(value) as unknown) } catch { return undefined } }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Row : undefined } catch { return undefined }
}
function text(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 }
function stableJson(value: unknown): string {
  const visit = (item: unknown): unknown => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item
    if (typeof item === "number" && Number.isFinite(item)) return item
    if (Array.isArray(item)) return item.map(visit)
    const row = record(item)
    if (!row) throw new TypeError("sponsorship_source_not_json")
    return Object.fromEntries(Object.keys(row).sort().map(key => [key, visit(row[key])]))
  }
  return JSON.stringify(visit(value))
}
function sha(value: unknown): string { return `sha256:${createHash("sha256").update(stableJson(value), "utf8").digest("hex")}` }
function ordinaryScout(task: SponsorshipCandidateSourceTask): boolean {
  const context = record(task.context)
  return task.role === "scout" && task.taskType === "job_discovery" && task.status === "completed"
    && text(task.userId) && text(task.id) && text(task.sessionId) && text(task.turnId) && text(task.rootTaskId) && text(task.parentTaskId)
    && Number.isSafeInteger(task.attemptCount) && task.attemptCount > 0 && !!context
    && !["selectedJobPreparation", "coverLetterBase", "writerReviewFeedback"].some(key => Object.hasOwn(context, key))
}
function scopeFromTask(task: SponsorshipCandidateSourceTask): TaskGraphVerificationScope {
  return { userId: task.userId, sessionId: task.sessionId!, turnId: task.turnId!, rootTaskId: task.rootTaskId!,
    parentTaskId: task.parentTaskId!, taskId: task.id, attemptCount: task.attemptCount }
}
function candidatesFrom(value: unknown): SponsorshipCandidate[] | null {
  const structured = record(record(value)?.structuredResult)
  if (!structured) return null
  try {
    const result = validateRoleResult(structured, "scout")
    if (result.candidates.length > MAX_CANDIDATES) return null
    const candidates = result.candidates.map(candidate => ({ jobId: candidate.jobId, source: candidate.source, url: candidate.url }))
    return candidates.every(candidate => isCanonicalJobId(candidate.jobId))
      && new Set(candidates.map(candidate => candidate.jobId)).size === candidates.length ? candidates : null
  } catch { return null }
}
function selectedCandidates(candidates: readonly SponsorshipCandidate[], jobIds?: readonly string[]): readonly SponsorshipCandidate[] | null {
  if (jobIds === undefined) return candidates
  if (!Array.isArray(jobIds) || jobIds.length === 0 || new Set(jobIds).size !== jobIds.length
    || jobIds.some(id => !isCanonicalJobId(id) || !candidates.some(candidate => candidate.jobId === id))) return null
  const selected = new Set(jobIds)
  return candidates.filter(candidate => selected.has(candidate.jobId))
}
function receiptDigest(receipts: readonly SponsorshipReceipt[]): string {
  return sha([...receipts].map(receipt => ({ callItem: [receipt.call.id, receipt.call.revision], resultItem: [receipt.result.id, receipt.result.revision],
    stepId: receipt.call.stepId, attempt: receipt.call.attempt, ordinal: receipt.call.ordinal, toolCallId: receipt.callContent.toolCallId,
    toolVersion: receipt.callContent.toolVersion, outcome: receipt.outcome, callStatus: receipt.callContent.status,
    errorCode: receipt.resultContent.errorCode, outputDigest: sha(receipt.resultContent.output ?? null) })))
}
function sourceContext(job: Row) {
  const description = typeof job.description === "string" ? job.description : "", url = typeof job.url === "string" ? job.url : ""
  const source = typeof job.source === "string" ? job.source : "", company = typeof job.company === "string" ? job.company : ""
  const role = typeof job.role === "string" ? job.role : "", location = typeof job.location === "string" ? job.location : null
  let sourceUrl = ""
  try { const parsed = new URL(url); if (parsed.protocol === "http:" || parsed.protocol === "https:") sourceUrl = parsed.origin } catch { /* contract parser rejects invalid URLs */ }
  let descriptionExcerpt = "", bytes = 0
  for (const character of description) { const size = Buffer.byteLength(character, "utf8"); if (bytes + size > MAX_EXCERPT_BYTES) break; descriptionExcerpt += character; bytes += size }
  return { source, sourceUrl, company, role, location, descriptionExcerpt, descriptionExcerptStartByte: 0 }
}
function observation(scope: TaskGraphVerificationScope, result: CandidateResolution): SponsorshipObservation | null {
  const role = result.status === "verified" ? String(result.source.job.role ?? "") : ""
  const sourceReceiptDigest = result.status === "verified" ? result.receiptDigest
    : result.status === "unavailable" ? result.receiptDigest : null
  const materialDigest = result.status === "verified" ? `sha256:${result.source.materialDigest}` : null
  const roleDigest = sponsorshipRoleDigest(role)
  const binding: SponsorshipObservationBinding = { bindingDigest: sha({ scope, jobId: result.jobId,
    roleDigest, sourceReceiptDigest, materialDigest, targetCountryCode: null }), sourceReceiptDigest, materialDigest, roleDigest, targetCountryCode: null }
  if (result.status === "not_checked") return parseSponsorshipObservation({ schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA,
    status: "not_checked", reason: "not_performed", binding }, { binding })
  if (result.status === "unavailable") return parseSponsorshipObservation({ schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA,
    status: "unavailable", reason: result.reason, binding }, { binding })
  const context = sourceContext(result.source.job)
  return parseSponsorshipObservation({ schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "inconclusive",
    reason: "interpretation_unverified", binding, sourceContext: context }, { binding, sourceContext: context,
    sourceFields: { description: typeof result.source.job.description === "string" ? result.source.job.description : null } })
}
function failedObservation(scope: TaskGraphVerificationScope, jobId: string): SponsorshipObservation | null {
  const roleDigest = sponsorshipRoleDigest(""), sourceReceiptDigest = null, materialDigest = null
  const binding: SponsorshipObservationBinding = { bindingDigest: sha({ scope, jobId, roleDigest,
    sourceReceiptDigest, materialDigest, targetCountryCode: null }), sourceReceiptDigest, materialDigest, roleDigest, targetCountryCode: null }
  return parseSponsorshipObservation({ schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "unavailable",
    reason: "read_failed", binding }, { binding })
}
function unavailable(candidate: SponsorshipCandidate, reason: Extract<SponsorshipObservation, { status: "unavailable" }>["reason"], digest: string | null): CandidateResolution {
  return { jobId: candidate.jobId, candidate, status: "unavailable", reason, receiptDigest: digest }
}

/** Shared canonical source resolver. Raw Job bytes are returned only by the explicit Reviewer lane below. */
async function resolveCandidates(client: Queryable, task: SponsorshipCandidateSourceTask,
  jobIds?: readonly string[]): Promise<readonly CandidateResolution[] | undefined> {
  if (!ordinaryScout(task)) return undefined
  const candidates = candidatesFrom(task.result), selected = candidates && selectedCandidates(candidates, jobIds)
  if (!candidates || candidates.length === 0 || !selected || selected.length === 0) return undefined
  const scope = scopeFromTask(task)
  const result = await client.query(`SELECT task."id", session."userId" AS "userId", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId",
      task."role", task."taskType", task."status", task."attemptCount", task."result", task."context"
    FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
    WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4 AND task."parentTaskId" = $5
      AND task."role" = 'scout' AND task."taskType" = 'job_discovery' AND task."status" = 'completed' AND task."attemptCount" = $7
      AND session."userId" = $6 AND turn."userId" = $6 AND turn."rootTaskId" = $4`,
  [task.id, task.sessionId, task.turnId, task.rootTaskId, task.parentTaskId, task.userId, task.attemptCount])
  const durable = record(result.rows[0]), context = record(durable?.context)
  const durableCandidates = durable && candidatesFrom({ structuredResult: record(durable.result)?.structuredResult })
  if (!durable || result.rows.length !== 1 || durable.id !== task.id || durable.userId !== task.userId || durable.sessionId !== task.sessionId
    || durable.turnId !== task.turnId || durable.rootTaskId !== task.rootTaskId || durable.parentTaskId !== task.parentTaskId
    || durable.role !== "scout" || durable.taskType !== "job_discovery" || durable.status !== "completed"
    || Number(durable.attemptCount) !== task.attemptCount || !context || ["selectedJobPreparation", "coverLetterBase", "writerReviewFeedback"].some(key => Object.hasOwn(context, key))
    || !durableCandidates || stableJson(durableCandidates) !== stableJson(candidates)) throw new Error("sponsorship_task_scope_invalid")
  const count = await client.query(`SELECT COUNT(*) FILTER (WHERE item."type" = 'tool_call') AS "callCount", COUNT(*) FILTER (WHERE item."type" = 'tool_result') AS "resultCount"
      FROM "agent_items" AS item JOIN "agent_steps" AS step ON step."id" = item."stepId" AND step."sessionId" = item."sessionId" AND step."turnId" = item."turnId" AND step."taskId" = item."taskId"
      JOIN "sub_agent_tasks" AS task ON task."id" = item."taskId" AND task."sessionId" = item."sessionId" AND task."turnId" = item."turnId"
      JOIN "agent_sessions" AS session ON session."id" = item."sessionId"
      JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId"
      WHERE item."taskId" = $1 AND item."sessionId" = $2 AND item."turnId" = $3 AND item."type" IN ('tool_call','tool_result') AND step."attempt" = $4
        AND task."rootTaskId" = $5 AND task."parentTaskId" = $6 AND session."userId" = $7 AND turn."userId" = $7 AND turn."rootTaskId" = $5`,
  [scope.taskId, scope.sessionId, scope.turnId, scope.attemptCount, scope.rootTaskId, scope.parentTaskId, scope.userId])
  const counts = record(count.rows[0]), hasReceiptRows = Number(counts?.callCount ?? 0) > 0 || Number(counts?.resultCount ?? 0) > 0
  const receipts: TaskGraphVerificationReceipts | undefined = hasReceiptRows ? await loadTaskGraphSponsorshipReceipts(client, scope) : undefined
  const allCalls = receipts?.items.filter(item => item.type === "tool_call" && record(item.content)?.toolName === "jobs.get") ?? []
  const invalidJobsGet = allCalls.some(item => { const call = record(item.content); return !call
    || !exactSponsorshipRecord(call, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
    || !exactSponsorshipRecord(call.input, ["jobId"]) || !isCanonicalJobId(record(call.input)?.jobId) })
  const pairs = receipts ? sponsorshipReceiptPairs(receipts, candidates) : new Map<string, SponsorshipReceipt[]>(), output: CandidateResolution[] = []
  const archiveBudget = { used: 0 }, dataSource = createPostgresReadToolDataSource(client)
  for (const candidate of selected) {
    const calls = pairs.get(candidate.jobId) ?? []
    if (calls.length > 1) { output.push(unavailable(candidate, "duplicate_receipt", receiptDigest(calls))); continue }
    if (calls.length === 0) {
      output.push(invalidJobsGet ? unavailable(candidate, "invalid_receipt", null) : { jobId: candidate.jobId, candidate, status: "not_checked" }); continue
    }
    const digest = receiptDigest(calls), receipt = calls[0]!, input = record(receipt.callContent.input)
    if (!exactSponsorshipRecord(receipt.callContent, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
      || !exactSponsorshipRecord(receipt.resultContent, ["toolCallId", "output", "errorCode"]) || receipt.outcome !== "completed"
      || receipt.callContent.toolName !== "jobs.get" || receipt.callContent.status !== "completed" || receipt.callContent.toolVersion !== "1"
      || receipt.callContent.errorCode !== null || receipt.resultContent.errorCode !== null || input?.jobId !== candidate.jobId) {
      output.push(unavailable(candidate, "read_failed", digest)); continue
    }
    const inline = exactSponsorshipRecord(receipt.resultContent.output, ["job"]), initialJob = inline && record(inline.job)
    if (inline?.job === null) { output.push(unavailable(candidate, "source_missing", digest)); continue }
    if (initialJob && initialJob.id !== candidate.jobId) { output.push(unavailable(candidate, "wrong_job", digest)); continue }
    const archiveBytes = archivedSponsorshipJobGetByteCount(receipt.resultContent.output)
    if (archiveBytes !== null) {
      if (archiveBudget.used + archiveBytes > MAX_ARCHIVED_BYTES_PER_READ) { output.push(unavailable(candidate, "read_failed", digest)); continue }
      archiveBudget.used += archiveBytes
    }
    const proof = await readSponsorshipSourceProofWithClient(client, scope, candidate.jobId, receipt)
    if (!proof) { output.push(unavailable(candidate, "invalid_receipt", digest)); continue }
    const proofJob = proof.job
    if (typeof proofJob.source !== "string" || !proofJob.source.trim() || candidate.source !== proofJob.source || candidate.url !== proofJob.url
      || typeof proofJob.url !== "string" || !text(proofJob.company) || !text(proofJob.role)) {
      output.push(unavailable(candidate, "source_missing", digest)); continue
    }
    let currentJob: Row | null
    try { currentJob = await dataSource.getJob(scope.userId, candidate.jobId) as Row | null }
    catch { output.push(unavailable(candidate, "read_failed", digest)); continue }
    if (!currentJob) { output.push(unavailable(candidate, "source_missing", digest)); continue }
    const materialDigest = jobSourceMaterialDigest(currentJob)
    if (!materialDigest) { output.push(unavailable(candidate, "invalid_receipt", digest)); continue }
    if (proof.materialDigest !== materialDigest) { output.push(unavailable(candidate, "source_drift", digest)); continue }
    output.push({ jobId: candidate.jobId, candidate, status: "verified", receiptDigest: digest,
      source: { job: currentJob, materialDigest }, scoutResultDigest: sha(durable.result) })
  }
  return output
}

export async function readSponsorshipTaskObservationsWithClient(client: Queryable,
  task: SponsorshipCandidateSourceTask): Promise<readonly BoundSponsorshipObservation[] | undefined> {
  const resolved = await resolveCandidates(client, task)
  return resolved?.map(value => ({ jobId: value.jobId,
    observation: observation(scopeFromTask(task), value) ?? failedObservation(scopeFromTask(task), value.jobId)! }))
}

/** Raw source is a server-only review packet input; callers must already hold the exact owner/attempt fences. */
export async function readSponsorshipReviewerSourceWithClient(client: Queryable, task: SponsorshipCandidateSourceTask,
  jobId: string): Promise<Readonly<{ job: Row; scoutResultDigest: string; sourceReceiptDigest: string; materialDigest: string }> | undefined> {
  const resolved = await resolveCandidates(client, task, [jobId]), selected = resolved?.[0]
  return selected?.status === "verified"
    ? { ...selected.source, materialDigest: `sha256:${selected.source.materialDigest}`,
      scoutResultDigest: selected.scoutResultDigest, sourceReceiptDigest: selected.receiptDigest }
    : undefined
}

export function sponsorshipCandidateJobIds(task: SponsorshipCandidateSourceTask): readonly string[] | null {
  if (!ordinaryScout(task)) return null
  return candidatesFrom(task.result)?.map(candidate => candidate.jobId) ?? null
}

export function failedSponsorshipTaskObservations(task: SponsorshipCandidateSourceTask): readonly BoundSponsorshipObservation[] | undefined {
  const jobIds = sponsorshipCandidateJobIds(task)
  if (!jobIds?.length) return undefined
  const scope = scopeFromTask(task)
  return jobIds.flatMap(jobId => {
    const frame = failedObservation(scope, jobId)
    return frame ? [{ jobId, observation: frame }] : []
  })
}
