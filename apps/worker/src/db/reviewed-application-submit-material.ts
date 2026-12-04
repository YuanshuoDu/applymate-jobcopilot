import type { PoolClient } from "pg"
import {
  bindReviewedApplicationSubmissionMaterial,
  hashAgentReceiptValue,
  hashApplicationSubmissionMaterial,
  isApplicationSubmissionManifest,
  matchesReviewedApplicationMaterialProof,
  parseReviewedApplicationFillBrowserStartEvent,
  parseReviewedApplicationFillSource,
  readAgentSelectedJobMaterial,
  type AgentSelectedJobMaterialQueryClient,
  type AgentSelectedJobMaterial,
  type AgentSelectedJobQueryParameter,
  type LegacyApplicationSubmissionMaterial,
  type ReviewedApplicationFillSourceSelection,
} from "@jobcopilot/shared"
import { ApplicationSubmitFenceError, type ApplicationSubmitIdentity } from "../queue/application-submit-fence.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { readCurrentReviewedFillMaterial } from "../runtime/reviewed-application-fill-binding.js"
import { hashArtifactContent } from "../runtime/subagents/artifact-adapters.js"

type Client = Pick<PoolClient, "query">
type ApprovalMaterial = Readonly<{ resourceHash: string; materialHash: string; answersHash: string; payload: unknown }>
type TaskRow = {
  id: string; userId: string; jobId: string; sessionId: string; fillTurnId: string; fillTurnSessionId: string; fillTurnUserId: string
  resumeId: string | null; coverLetterId: string | null; confirmedAnswers: unknown
}
type FillerRow = { id: string; attemptCount: number }
type EventRow = { actor: string; data: unknown; createdAt: Date | string }
type ArtifactRow = {
  id: string; userId: string; jobId: string; artifactType: string; lifecycle: string; content: unknown; hash: string
  baseId: string; baseHash: string; previousHash: string | null; version: number
  constraintHash: string; provenanceRefs: unknown; evidenceRefs: unknown
}
const REVIEWED_MANIFEST_SCHEMA = "agent-harness.application-submission.v2"
const LEGACY_MANIFEST_SCHEMA = "agent-harness.application-submission.v1"
const MAX_SOURCE_ID_LENGTH = 256 // Matches the shared reviewed fill binding ID limit.

export type ReviewedApplicationSubmitMaterial = Readonly<{
  artifactHash: string
  reviewedCoverLetter?: string
  resumeSource?: Pick<AgentSelectedJobMaterial, "job" | "baseResume">
}>

declare const completedFillBindingBrand: unique symbol
export type CompletedFillSubmitReservationBinding = Readonly<{ [completedFillBindingBrand]: true }>
const completedFillScopes = new WeakMap<CompletedFillSubmitReservationBinding, Readonly<ApplicationSubmissionStartScope>>()

/** Binds the trusted Worker's exact invocation. Eligibility is re-read under the reservation fences. */
export function createCompletedFillSubmitReservationBinding(scope: ApplicationSubmissionStartScope): CompletedFillSubmitReservationBinding {
  const { userId, sessionId, turnId, fillTurnId, jobId, applicationTaskId, approvalId, constraintHash, workerTaskId, executionId } = scope
  if (turnId !== fillTurnId || typeof constraintHash !== "string" || constraintHash.length !== 64 || !/^[a-f0-9]{64}$/.test(constraintHash)
    || ![userId, sessionId, turnId, jobId, applicationTaskId, approvalId, workerTaskId, executionId].every(validScopeId)) {
    throw new ApplicationSubmitFenceError("submission_scope_mismatch", "The completed Fill submission scope is incomplete.")
  }
  const binding = Object.freeze({}) as CompletedFillSubmitReservationBinding
  completedFillScopes.set(binding, Object.freeze({
    userId, sessionId, turnId, fillTurnId, jobId, applicationTaskId, approvalId, constraintHash, workerTaskId, executionId,
  }))
  return binding
}

export function readCompletedFillSubmitReservationScope(
  binding: CompletedFillSubmitReservationBinding, identity: ApplicationSubmitIdentity,
): Readonly<ApplicationSubmissionStartScope> | null {
  const scope = completedFillScopes.get(binding)
  return scope && scope.userId === identity.userId && scope.sessionId === identity.sessionId && scope.fillTurnId === identity.fillTurnId
    && scope.jobId === identity.jobId && scope.applicationTaskId === identity.applicationTaskId && scope.approvalId === identity.approvalId
    && scope.constraintHash === identity.constraintHash ? scope : null
}

function validScopeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim()
    && !/[\u0000-\u001f\u007f]/.test(value)
}

/** Reads the private selector from the exact fill Turn on the caller's tenant transaction. */
export async function readReviewedApplicationSubmitSelection(client: Client, identity: ApplicationSubmitIdentity): Promise<ReviewedApplicationFillSourceSelection> {
  const turn = await client.query<{ input: unknown }>(
    'SELECT "input" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3',
    [identity.fillTurnId, identity.sessionId, identity.userId],
  )
  return turn.rows.length === 1 ? parseReviewedApplicationFillSource(turn.rows[0]?.input) : { kind: "invalid" }
}

async function browserStartEvents(client: Client, identity: ApplicationSubmitIdentity): Promise<EventRow[]> {
  const result = await client.query<EventRow>(
    `SELECT "actor", "data", "createdAt" FROM "application_task_events" WHERE "taskId" = $1
       AND "type" = 'reviewed_application_fill_browser_started'
       AND ("data"->>'fillTurnId' = $2 OR jsonb_typeof("data"->'fillTurnId') IS DISTINCT FROM 'string'
         OR length("data"->>'fillTurnId') NOT BETWEEN 1 AND ${MAX_SOURCE_ID_LENGTH}
         OR ("data"->>'fillTurnId') ~ '^[[:space:]]|[[:space:]]$') LIMIT 2`,
    [identity.applicationTaskId, identity.fillTurnId],
  )
  return result.rows
}

/** Recognizes this exact task's reviewed manifest when a durable Turn selector is missing. */
export async function hasReviewedSubmissionArtifact(client: Client, identity: ApplicationSubmitIdentity): Promise<boolean> {
  const result = await client.query<{ content: unknown }>(
    `SELECT "content" FROM "agent_artifact" WHERE "id" = $1 AND "userId" = $2 AND "jobId" = $3
       AND "artifactType" = 'application' AND "lifecycle" = 'base' LIMIT 2`,
    [`application:${identity.applicationTaskId}`, identity.userId, identity.jobId],
  )
  if (!result.rows.length) return false
  const content = result.rows[0]?.content
  if (result.rows.length !== 1 || !isApplicationSubmissionManifest(content)) return true
  return content.schemaVersion !== LEGACY_MANIFEST_SCHEMA
}

/** A removed selector cannot downgrade an already reviewed occurrence to the legacy path. */
export async function hasReviewedSubmissionEvidence(client: Client, identity: ApplicationSubmitIdentity): Promise<boolean> {
  return (await browserStartEvents(client, identity)).length > 0 || await hasReviewedSubmissionArtifact(client, identity)
}

export async function reviewedApplicationSubmitIsOpen(client: Client, identity: ApplicationSubmitIdentity): Promise<boolean> {
  const result = await client.query<{ sessionStatus: string; turnStatus: string; stopped: boolean }>(
    `SELECT session.status AS "sessionStatus", turn.status AS "turnStatus",
       EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'turn.interrupted') AS stopped
       FROM "agent_sessions" session JOIN "agent_turns" turn ON turn."sessionId" = session.id AND turn."userId" = $3
       WHERE session.id = $1 AND turn.id = $2 AND session."userId" = $3
         AND EXISTS (SELECT 1 FROM "application_tasks" app WHERE app.id = $4 AND app."jobId" = $5
           AND app."userId" = $3 AND app."sessionId" = $1 AND app."fillTurnId" = $2
           AND app.status = 'filling' AND app.checkpoint = 'browser_active')`,
    [identity.sessionId, identity.fillTurnId, identity.userId, identity.applicationTaskId, identity.jobId],
  )
  const row = result.rows[0]
  return result.rows.length === 1 && !!row?.sessionStatus && !!row.turnStatus && row.stopped === false
    && !["aborted", "archived", "closed", "completed", "failed", "cancelled"].includes(row.sessionStatus)
    && !["interrupted", "cancelled", "completed", "failed"].includes(row.turnStatus)
}

/** Revalidates the signed manifest and exact browser-start proof on the caller's locked transaction. */
export async function readReviewedApplicationSubmitMaterial(input: {
  client: Client
  identity: ApplicationSubmitIdentity
  sourceTurnId: string
  approval: ApprovalMaterial
  currentSource: boolean
  includeResumeSource?: boolean
}): Promise<ReviewedApplicationSubmitMaterial | null> {
  const { client, identity, sourceTurnId, approval } = input
  const tasks = await client.query<TaskRow>(
    `SELECT "id", "userId", "jobId", "sessionId", "fillTurnId", "fillTurnSessionId", "fillTurnUserId", "resumeId", "coverLetterId", "confirmedAnswers"
       FROM "application_tasks" WHERE "id" = $1 AND "userId" = $2 AND "jobId" = $3 AND "sessionId" = $4
         AND "fillTurnId" = $5 AND "fillTurnSessionId" = $4 AND "fillTurnUserId" = $2 LIMIT 2`,
    [identity.applicationTaskId, identity.userId, identity.jobId, identity.sessionId, identity.fillTurnId],
  )
  const task = tasks.rows[0]
  if (tasks.rows.length !== 1 || !task || !sameTask(task, identity)) return null
  const fillers = await client.query<FillerRow>(
    `SELECT filler."id", filler."attemptCount" FROM "sub_agent_tasks" filler
       JOIN "agent_turns" turn ON turn."id" = filler."turnId" AND turn."sessionId" = filler."sessionId" AND turn."userId" = $3
       WHERE filler."sessionId" = $1 AND filler."turnId" = $2 AND filler."role" = 'application_filler'
         AND filler."taskType" = 'application_fill_for_review' AND filler.status = 'completed'
         AND filler."leaseOwner" IS NULL AND filler."leaseExpiresAt" IS NULL AND filler."interruptRequestedAt" IS NULL LIMIT 2`,
    [identity.sessionId, identity.fillTurnId, identity.userId],
  )
  const filler = fillers.rows[0]
  if (fillers.rows.length !== 1 || !filler || !Number.isSafeInteger(filler.attemptCount) || filler.attemptCount < 1) return null
  const events = await browserStartEvents(client, identity)
  const event = events[0]
  const binding = events.length === 1 && event?.actor === "worker" ? parseReviewedApplicationFillBrowserStartEvent(event.data) : null
  if (!binding || !event || !firedUnderLease(event.createdAt, binding.leaseExpiresAt)
    || binding.userId !== identity.userId || binding.sessionId !== identity.sessionId || binding.fillTurnId !== identity.fillTurnId
    || binding.jobId !== identity.jobId || binding.applicationTaskId !== identity.applicationTaskId
    || binding.fillerTaskId !== filler.id || binding.attemptCount > filler.attemptCount || binding.proof.sourceTurnId !== sourceTurnId) return null
  const artifacts = await client.query<ArtifactRow>(
    `SELECT "id", "userId", "jobId", "artifactType", "lifecycle", "content", "hash", "baseId", "baseHash",
       "previousHash", "version", "constraintHash", "provenanceRefs", "evidenceRefs" FROM "agent_artifact"
       WHERE "id" = $1 AND "userId" = $2 AND "jobId" = $3 AND "artifactType" = 'application' AND "lifecycle" = 'base' LIMIT 2`,
    [`application:${task.id}`, identity.userId, identity.jobId],
  )
  const artifact = artifacts.rows[0]
  if (artifacts.rows.length !== 1 || !artifact || !sameBaseArtifact(artifact, task, approval.resourceHash)) return null
  const manifest = artifact.content
  if (!isApplicationSubmissionManifest(manifest) || manifest.schemaVersion !== REVIEWED_MANIFEST_SCHEMA || !matchesTaskMaterial(manifest, task)) return null
  const answers = await hashAgentReceiptValue("answers", task.confirmedAnswers ?? null)
  const material = await bindReviewedApplicationSubmissionMaterial(approval.payload, binding.proof)
  if (!material || !matchesTaskMaterial(material, task) || manifest.answersHash !== answers || approval.answersHash !== answers
    || manifest.reviewedCoverLetterHash !== material.reviewedCoverLetterHash
    || await hashApplicationSubmissionMaterial(material) !== approval.materialHash) return null
  if (!input.currentSource) return { artifactHash: approval.resourceHash }
  const current = await readCurrentReviewedFillMaterial(client, {
    userId: identity.userId, sessionId: identity.sessionId, jobId: identity.jobId, sourceTurnId,
  })
  if (!current) return null
  const { content, ...proof } = current
  if (typeof content !== "string" || !content.trim() || !await matchesReviewedApplicationMaterialProof(material, proof)) return null
  const selected = await readSelectedSource(client, identity)
  if (!selected || selected.preparation.sourceDigest !== proof.sourceDigest || selected.baseResume.id !== task.resumeId) return null
  return {
    artifactHash: approval.resourceHash,
    reviewedCoverLetter: content,
    ...(input.includeResumeSource ? { resumeSource: { job: selected.job, baseResume: selected.baseResume } } : {}),
  }
}

/** Reads the exact source snapshot after the reviewed proof reader has locked its source rows. */
async function readSelectedSource(client: Client, identity: ApplicationSubmitIdentity): Promise<AgentSelectedJobMaterial | null> {
  const queryClient: AgentSelectedJobMaterialQueryClient = {
    query: async <Row>(sql: string, values: readonly AgentSelectedJobQueryParameter[]) => {
      const result = await client.query<Record<string, unknown>>(sql, [...values])
      return { rows: result.rows as unknown as readonly Row[] }
    },
  }
  try { return await readAgentSelectedJobMaterial(queryClient, { userId: identity.userId, jobId: identity.jobId }) }
  catch { return null }
}

function sameTask(task: TaskRow, identity: ApplicationSubmitIdentity): boolean {
  return task.id === identity.applicationTaskId && task.userId === identity.userId && task.jobId === identity.jobId
    && task.sessionId === identity.sessionId && task.fillTurnId === identity.fillTurnId
    && task.fillTurnSessionId === identity.sessionId && task.fillTurnUserId === identity.userId
}
function matchesTaskMaterial(material: LegacyApplicationSubmissionMaterial, task: TaskRow): boolean {
  return material.applicationTaskId === task.id && material.jobId === task.jobId
    && material.resumeId === task.resumeId && material.coverLetterId === task.coverLetterId
}
function firedUnderLease(value: Date | string, expiry: string): boolean {
  if (!(value instanceof Date) && typeof value !== "string") return false
  const createdAt = value instanceof Date ? value : new Date(value)
  return Number.isFinite(createdAt.getTime()) && createdAt.getTime() < new Date(expiry).getTime()
}
function sameBaseArtifact(artifact: ArtifactRow, task: TaskRow, resourceHash: string): boolean {
  const id = `application:${task.id}`, ref = `application-task:${task.id}`
  const refsMatch = (value: unknown) => Array.isArray(value) && value.length === 1 && value[0] === ref
  if (!/^[a-f0-9]{64}$/.test(resourceHash) || artifact.id !== id || artifact.userId !== task.userId || artifact.jobId !== task.jobId
    || artifact.artifactType !== "application" || artifact.lifecycle !== "base" || artifact.baseId !== id
    || artifact.baseHash !== artifact.hash || artifact.hash !== `sha256:${resourceHash}` || artifact.version !== 1
    || artifact.previousHash !== null || !refsMatch(artifact.provenanceRefs) || !refsMatch(artifact.evidenceRefs)) return false
  try {
    return artifact.constraintHash === hashArtifactContent({ applicationTaskId: task.id, jobId: task.jobId })
      && hashArtifactContent(artifact.content) === artifact.hash
  } catch { return false }
}
