import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import type pg from "pg"
import { SPONSORSHIP_OBSERVATION_SCHEMA, parseSponsorshipObservation, sponsorshipRoleDigest, toSponsorshipObservationPublicFrame,
  type SponsorshipObservation, type SponsorshipObservationBinding, type SponsorshipObservationPublicFrame } from "./sponsorship-observation-contract.js"
import { jobSourceMaterialDigest } from "../tools/job-source-proof.js"
import { loadTaskGraphSponsorshipReceipts, type TaskGraphVerificationReceipts } from "./task-graph-pg-verification-receipts.js"
import { archivedSponsorshipJobGetByteCount, exactSponsorshipRecord, readSponsorshipSourceProofWithClient,
  sponsorshipReceiptPairs, type SponsorshipCandidate, type SponsorshipReceipt } from "./sponsorship-source-proof-reader.js"
import type { TaskGraphVerificationScope } from "./task-graph-pg-verification-receipt-validation.js"
import { validateRoleResult } from "./role-results.js"
import { createPostgresReadToolDataSource } from "../tools/read-data-source.js"
import { isCanonicalJobId } from "../tools/job-read-output-redaction.js"
import type { CoordinationTaskView, SponsorshipWaitObservation } from "../tools/coordination-types.js"

type Row = Record<string, unknown>
type Pool = Readonly<{ connect(): Promise<pg.PoolClient> }>
export type SponsorshipWaitTask = Pick<CoordinationTaskView,
  "id" | "userId" | "sessionId" | "turnId" | "rootTaskId" | "parentTaskId" | "role" | "taskType" | "status" | "attemptCount" | "context" | "result">
export type BoundSponsorshipObservation = Readonly<{ jobId: string; observation: SponsorshipObservation }>
const GUIDANCE = "Use owner-scoped jobs.get for this Job. Sponsorship interpretation remains unverified without an independent same-role, same-country review bound to the exact source." as const
const MAX_EXCERPT_BYTES = 1024
const MAX_CANDIDATES = 50
const MAX_ARCHIVED_BYTES_PER_READ = 2 * 1024 * 1024

function record(value: unknown): Row | undefined {
  if (typeof value === "string") { try { return record(JSON.parse(value) as unknown) } catch { return undefined } }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Row : undefined } catch { return undefined }
}
function text(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 }
function sha(value: unknown): string { return `sha256:${createHash("sha256").update(stableJson(value), "utf8").digest("hex")}` }
function stableJson(value: unknown): string {
  const visit = (input: unknown): unknown => {
    if (input === null || typeof input === "string" || typeof input === "boolean") return input
    if (typeof input === "number" && Number.isFinite(input)) return input
    if (Array.isArray(input)) return input.map(visit)
    const row = record(input); if (!row) throw new TypeError("sponsorship_receipt_not_json")
    return Object.fromEntries(Object.keys(row).sort().map(key => [key, visit(row[key])]))
  }
  return JSON.stringify(visit(value))
}
function utf8Prefix(value: string, maxBytes: number): string {
  let result = "", size = 0
  for (const character of value) { const next = Buffer.byteLength(character, "utf8"); if (size + next > maxBytes) break; result += character; size += next }
  return result
}
function ordinaryScout(task: SponsorshipWaitTask): boolean {
  const context = record(task.context)
  return task.role === "scout" && task.taskType === "job_discovery" && task.status === "completed"
    && text(task.userId) && text(task.id) && text(task.sessionId) && text(task.turnId) && text(task.rootTaskId) && text(task.parentTaskId)
    && Number.isSafeInteger(task.attemptCount) && task.attemptCount > 0 && !!context
    && !["selectedJobPreparation", "coverLetterBase", "writerReviewFeedback"].some(key => Object.hasOwn(context, key))
}
function scopeFromTask(task: SponsorshipWaitTask): TaskGraphVerificationScope {
  return { userId: task.userId, sessionId: task.sessionId, turnId: task.turnId!, rootTaskId: task.rootTaskId!,
    parentTaskId: task.parentTaskId!, taskId: task.id, attemptCount: task.attemptCount }
}
function candidatesFrom(value: unknown): SponsorshipCandidate[] | null {
  const envelope = record(value), structured = envelope && record(envelope.structuredResult)
  if (!structured) return null
  try {
    const result = validateRoleResult(structured, "scout")
    if (result.candidates.length > MAX_CANDIDATES) return null
    const candidates = result.candidates.map(candidate => ({ jobId: candidate.jobId, source: candidate.source, url: candidate.url }))
    return candidates.every(candidate => isCanonicalJobId(candidate.jobId))
      && new Set(candidates.map(candidate => candidate.jobId)).size === candidates.length ? candidates : null
  } catch { return null }
}
export function sponsorshipCandidateJobIds(task: SponsorshipWaitTask): readonly string[] | null {
  if (!ordinaryScout(task)) return null
  return candidatesFrom(task.result)?.map(candidate => candidate.jobId) ?? null
}
function receiptDigest(receipts: readonly SponsorshipReceipt[]): string {
  return sha([...receipts].map(receipt => ({
    callItem: [receipt.call.id, receipt.call.revision], resultItem: [receipt.result.id, receipt.result.revision],
    stepId: receipt.call.stepId, attempt: receipt.call.attempt, ordinal: receipt.call.ordinal,
    toolCallId: receipt.callContent.toolCallId, toolVersion: receipt.callContent.toolVersion,
    outcome: receipt.outcome, callStatus: receipt.callContent.status, errorCode: receipt.resultContent.errorCode,
    outputDigest: sha(receipt.resultContent.output ?? null),
  })))
}
function binding(scope: TaskGraphVerificationScope, jobId: string, roleDigest: string,
  sourceReceiptDigest: string | null, materialDigest: string | null): SponsorshipObservationBinding {
  return { bindingDigest: sha({ scope, jobId, roleDigest, sourceReceiptDigest, materialDigest, targetCountryCode: null }),
    sourceReceiptDigest, materialDigest, roleDigest, targetCountryCode: null }
}
function makeObservation(scope: TaskGraphVerificationScope, jobId: string, role: string, status: SponsorshipObservation["status"],
  reason?: string, proof?: { readonly digest: string; readonly materialDigest: string; readonly job: Row }, sourceReceiptDigest: string | null = null): SponsorshipObservation | null {
  const roleDigest = sponsorshipRoleDigest(role), current = binding(scope, jobId, roleDigest,
    status === "inconclusive" ? proof?.digest ?? null : status === "unavailable" ? sourceReceiptDigest : null,
    status === "inconclusive" ? proof?.materialDigest ?? null : null)
  const raw = status === "inconclusive" && proof ? {
    schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status, reason: "interpretation_unverified", binding: current,
    sourceContext: sourceContext(proof.job),
  } : status === "not_checked" ? {
    schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status, reason: "not_performed", binding: current,
  } : { schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "unavailable", reason: reason ?? "invalid_receipt", binding: current }
  const context = status === "inconclusive" && proof ? sourceContext(proof.job) : undefined
  return parseSponsorshipObservation(raw, { binding: current, ...(context ? { sourceContext: context, sourceFields: { description: typeof proof!.job.description === "string" ? proof!.job.description : null } } : {}) })
}
function sourceContext(job: Row) {
  const description = typeof job.description === "string" ? job.description : ""
  const url = typeof job.url === "string" ? job.url : ""
  const source = typeof job.source === "string" ? job.source : ""
  const company = typeof job.company === "string" ? job.company : ""
  const role = typeof job.role === "string" ? job.role : ""
  const location = typeof job.location === "string" ? job.location : null
  let sourceUrl = ""
  try { const parsed = new URL(url); if (parsed.protocol === "http:" || parsed.protocol === "https:") sourceUrl = parsed.origin } catch { /* invalid source URL fails contract parsing */ }
  return { source, sourceUrl, company, role, location,
    descriptionExcerpt: utf8Prefix(description, MAX_EXCERPT_BYTES), descriptionExcerptStartByte: 0 }
}
function unavailable(scope: TaskGraphVerificationScope, candidate: SponsorshipCandidate, reason: Extract<SponsorshipObservation, { status: "unavailable" }> ["reason"],
  digest: string | null = null): SponsorshipObservation | null {
  return makeObservation(scope, candidate.jobId, "", "unavailable", reason, undefined, digest)
}
async function observeCandidate(client: Pick<pg.PoolClient, "query">, scope: TaskGraphVerificationScope,
  candidate: SponsorshipCandidate, calls: readonly SponsorshipReceipt[], invalidJobsGet: boolean, archiveBudget: { used: number }): Promise<SponsorshipObservation | null> {
  if (calls.length > 1) return unavailable(scope, candidate, "duplicate_receipt", receiptDigest(calls))
  if (calls.length === 0) return invalidJobsGet ? unavailable(scope, candidate, "invalid_receipt")
    : makeObservation(scope, candidate.jobId, "", "not_checked")
  const proofDigest = receiptDigest(calls), receipt = calls[0]!, callInput = record(receipt.callContent.input)
  if (!exactSponsorshipRecord(receipt.callContent, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
    || !exactSponsorshipRecord(receipt.resultContent, ["toolCallId", "output", "errorCode"])
    || receipt.outcome !== "completed" || receipt.callContent.status !== "completed" || receipt.callContent.toolVersion !== "1"
    || receipt.resultContent.errorCode !== null || !callInput || callInput.jobId !== candidate.jobId) return unavailable(scope, candidate, "read_failed", proofDigest)
  const output = exactSponsorshipRecord(receipt.resultContent.output, ["job"]), initialJob = output && record(output.job)
  if (output?.job === null) return unavailable(scope, candidate, "source_missing", proofDigest)
  if (initialJob && initialJob.id !== candidate.jobId) return unavailable(scope, candidate, "wrong_job", proofDigest)
  const archiveBytes = archivedSponsorshipJobGetByteCount(receipt.resultContent.output)
  if (archiveBytes !== null) {
    if (archiveBudget.used + archiveBytes > MAX_ARCHIVED_BYTES_PER_READ) return unavailable(scope, candidate, "read_failed", proofDigest)
    archiveBudget.used += archiveBytes
  }
  const source = await readSponsorshipSourceProofWithClient(client, scope, candidate.jobId, receipt)
  if (!source) return unavailable(scope, candidate, "invalid_receipt", proofDigest)
  const job = source.job
  if (typeof job.source !== "string" || !job.source.trim() || candidate.source !== job.source || candidate.url !== job.url
    || typeof job.url !== "string" || !text(job.company) || !text(job.role)) return unavailable(scope, candidate, "source_missing", proofDigest)
  let currentJob: Row | null
  try { currentJob = await createPostgresReadToolDataSource(client).getJob(scope.userId, candidate.jobId) as Row | null }
  catch { return unavailable(scope, candidate, "read_failed", proofDigest) }
  if (!currentJob) return unavailable(scope, candidate, "source_missing", proofDigest)
  const currentDigest = jobSourceMaterialDigest(currentJob)
  if (!currentDigest) return unavailable(scope, candidate, "invalid_receipt", proofDigest)
  if (source.materialDigest !== currentDigest) return unavailable(scope, candidate, "source_drift", proofDigest)
  const materialBinding = binding(scope, candidate.jobId, sponsorshipRoleDigest(job.role), proofDigest, `sha256:${source.materialDigest}`)
  const parsed = parseSponsorshipObservation({ schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "inconclusive",
    reason: "interpretation_unverified", binding: materialBinding, sourceContext: sourceContext(job) }, {
    binding: materialBinding, sourceContext: sourceContext(job), sourceFields: { description: typeof job.description === "string" ? job.description : null },
  })
  return parsed
}

/** Returns the canonical verified observations, including ephemeral model-only source context. */
export async function readSponsorshipTaskObservationsWithClient(client: Pick<pg.PoolClient, "query">,
  task: SponsorshipWaitTask): Promise<readonly BoundSponsorshipObservation[] | undefined> {
  if (!ordinaryScout(task)) return undefined
  const candidates = candidatesFrom(task.result)
  if (!candidates || candidates.length === 0) return undefined
  const scope = scopeFromTask(task)
  let savepointOpen = false
  try {
    await client.query("SAVEPOINT sponsorship_wait_observations"); savepointOpen = true
    const observations = await readInTransaction(client, task, candidates, scope)
    await client.query("RELEASE SAVEPOINT sponsorship_wait_observations")
    return observations
  } catch {
    if (savepointOpen) {
      await client.query("ROLLBACK TO SAVEPOINT sponsorship_wait_observations").catch(() => undefined)
      await client.query("RELEASE SAVEPOINT sponsorship_wait_observations").catch(() => undefined)
    }
    return failureObservations(candidates, scope)
  }
}

/** Public wait projection stays redacted and typed independently from model-only context. */
export async function readSponsorshipWaitObservationsWithClient(client: Pick<pg.PoolClient, "query">,
  task: SponsorshipWaitTask): Promise<readonly SponsorshipWaitObservation[] | undefined> {
  return publicFrames(await readSponsorshipTaskObservationsWithClient(client, task))
}

async function readInTransaction(client: Pick<pg.PoolClient, "query">, task: SponsorshipWaitTask,
  candidates: readonly SponsorshipCandidate[], scope: TaskGraphVerificationScope): Promise<readonly BoundSponsorshipObservation[]> {
  const result = await client.query(`SELECT task."id", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId", task."role", task."taskType", task."status", task."attemptCount", task."result", task."context"
      FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
      JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
      WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4 AND task."parentTaskId" = $5
        AND session."userId" = $6 AND turn."userId" = $6 AND turn."rootTaskId" = $4
        AND task."role" = 'scout' AND task."taskType" = 'job_discovery' AND task."status" = 'completed' AND task."attemptCount" = $7`,
    [task.id, task.sessionId, task.turnId, task.rootTaskId, task.parentTaskId, task.userId, task.attemptCount])
  const row = record(result.rows[0]), durableContext = record(row?.context)
  const durableCandidates = row && candidatesFrom({ structuredResult: record(row.result)?.structuredResult })
  if (!row || result.rows.length !== 1 || !durableContext || !durableCandidates
    || ["selectedJobPreparation", "coverLetterBase", "writerReviewFeedback"].some(key => Object.hasOwn(durableContext, key))
    || stableJson(durableCandidates) !== stableJson(candidates)) throw new Error("sponsorship_task_scope_invalid")
  const count = await client.query(`SELECT COUNT(*) FILTER (WHERE item."type" = 'tool_call') AS "callCount", COUNT(*) FILTER (WHERE item."type" = 'tool_result') AS "resultCount"
      FROM "agent_items" AS item JOIN "agent_steps" AS step ON step."id" = item."stepId" AND step."sessionId" = item."sessionId" AND step."turnId" = item."turnId" AND step."taskId" = item."taskId"
      JOIN "sub_agent_tasks" AS task ON task."id" = item."taskId" AND task."sessionId" = item."sessionId" AND task."turnId" = item."turnId"
      JOIN "agent_sessions" AS session ON session."id" = item."sessionId"
      JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId"
      WHERE item."taskId" = $1 AND item."sessionId" = $2 AND item."turnId" = $3 AND item."type" IN ('tool_call','tool_result') AND step."attempt" = $4
        AND task."rootTaskId" = $5 AND task."parentTaskId" = $6 AND session."userId" = $7 AND turn."userId" = $7 AND turn."rootTaskId" = $5`,
    [scope.taskId, scope.sessionId, scope.turnId, scope.attemptCount, scope.rootTaskId, scope.parentTaskId, scope.userId])
  const counts = record(count.rows[0]), callCount = Number(counts?.callCount ?? 0), resultCount = Number(counts?.resultCount ?? 0)
  let receipts: TaskGraphVerificationReceipts | undefined
  if (callCount > 0 || resultCount > 0) receipts = await loadTaskGraphSponsorshipReceipts(client, scope)
  const allCalls = receipts?.items.filter(item => item.type === "tool_call" && record(item.content)?.toolName === "jobs.get") ?? []
  const invalidJobsGet = allCalls.some(item => {
    const call = record(item.content)
    return !call || !exactSponsorshipRecord(call, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
      || !exactSponsorshipRecord(call.input, ["jobId"]) || !isCanonicalJobId(record(call.input)?.jobId)
  })
  const pairs = receipts ? sponsorshipReceiptPairs(receipts, candidates) : new Map<string, SponsorshipReceipt[]>()
  const observations: BoundSponsorshipObservation[] = [], archiveBudget = { used: 0 }
  for (const candidate of candidates) {
    const observation = await observeCandidate(client, scope, candidate, pairs.get(candidate.jobId) ?? [], invalidJobsGet, archiveBudget)
      ?? unavailable(scope, candidate, "invalid_receipt")
    if (observation) observations.push({ jobId: candidate.jobId, observation })
  }
  return observations
}

export async function readSponsorshipWaitObservations(pool: Pool, task: CoordinationTaskView): Promise<readonly SponsorshipWaitObservation[] | undefined> {
  if (!ordinaryScout(task)) return undefined
  const candidates = candidatesFrom(task.result)
  if (!candidates || candidates.length === 0) return undefined
  const scope = scopeFromTask(task)
  let client: Awaited<ReturnType<Pool["connect"]>>
  try { client = await pool.connect() } catch { return publicFrames(failureObservations(candidates, scope)) ?? [] }
  let transactionOpen = false
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"); transactionOpen = true
    await client.query("SELECT set_config('app.user_id', $1, true)", [task.userId])
    const observations = await readSponsorshipWaitObservationsWithClient(client, task)
    await client.query("COMMIT"); transactionOpen = false
    return observations
  } catch {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined)
    return publicFrames(failureObservations(candidates, scope)) ?? []
  } finally { client.release() }
}

function failureObservations(candidates: readonly SponsorshipCandidate[], scope: TaskGraphVerificationScope): readonly BoundSponsorshipObservation[] {
  return candidates.flatMap(candidate => { const observation = unavailable(scope, candidate, "read_failed"); return observation ? [{ jobId: candidate.jobId, observation }] : [] })
}
function publicFrames(observations: readonly BoundSponsorshipObservation[] | undefined): readonly SponsorshipWaitObservation[] | undefined {
  return observations?.map(({ jobId, observation }) => ({ jobId, sourceRef: "saved_job_listing", observation: toSponsorshipObservationPublicFrame(observation), guidance: GUIDANCE }))
}
