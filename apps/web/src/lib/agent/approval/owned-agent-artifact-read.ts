import type { Prisma } from "@prisma/client"
import { canonicalJson, isApplicationSubmissionManifest } from "@jobcopilot/shared"

import { currentTenantUserId, isTenantContextAuthenticated, tenantRlsEnabled } from "@/lib/db/tenant-store"
import { hashArtifactContent } from "../artifacts/hash"

type Tx = Prisma.TransactionClient
type ApplicationArtifactInput = Readonly<{
  userId: string
  applicationTaskId: string
  jobId: string
  expectedHash: string
  constraintHash: string
  manifest: unknown
}>
type ApplicationArtifactRow = Readonly<{
  id: string; userId: string; jobId: string; artifactType: string; lifecycle: string; baseId: string | null
  baseHash: string | null; hash: string; version: number; previousHash: string | null; constraintHash: string
  provenanceRefs: string[]; evidenceRefs: string[]; content: Prisma.JsonValue
}>
export type OwnedApplicationArtifactStatus = "missing" | "valid" | "invalid" | "unavailable"
type CoverLetterHeadInput = Readonly<{ userId: string; artifactId: string; jobId: string; version: number; contentHash: string }>
type CoverLetterHead = Readonly<{ id: string; content: Prisma.JsonValue }>
type ReviewedCoverLetterVersionInput = Readonly<{
  userId: string; sessionId: string; jobId: string; artifactId: string; version: number; contentHash: string
  sourceDigest: string; writerTaskId: string; reviewerTaskId: string; reviewerToolCallId: string; reviewHash: string
}>
type ReviewedCoverLetterVersion = Readonly<{ content: unknown }>

export async function readOwnedApplicationArtifactStatus(tx: Tx, input: ApplicationArtifactInput): Promise<OwnedApplicationArtifactStatus> {
  if (!validApplicationArtifactInput(input)) return "unavailable"
  const id = "application:" + input.applicationTaskId
  try {
    if (!tenantRlsEnabled()) {
      const row = await tx.agentArtifact.findFirst({
        where: { id, userId: input.userId, jobId: input.jobId },
        select: {
          id: true, userId: true, jobId: true, artifactType: true, lifecycle: true, baseId: true,
          baseHash: true, hash: true, version: true, previousHash: true, constraintHash: true,
          provenanceRefs: true, evidenceRefs: true, content: true,
        },
      })
      if (!row) return "missing"
      return validApplicationArtifact(row, input) ? "valid" : "invalid"
    }
    if (currentTenantUserId() !== input.userId || !isTenantContextAuthenticated(input.userId)) return "unavailable"
    const rows = await tx.$queryRawUnsafe<{ status: string }[]>(
      "SELECT app_private.app_read_owned_application_artifact_status($1, $2, $3, $4, $5, $6::jsonb) AS status",
      input.userId, input.applicationTaskId, input.jobId, input.expectedHash, input.constraintHash, JSON.stringify(input.manifest),
    )
    const status = rows.length === 1 ? rows[0]?.status : undefined
    return status === "missing" || status === "valid" || status === "invalid" ? status : "unavailable"
  } catch {
    return "unavailable"
  }
}

export async function readOwnedCoverLetterHead(tx: Tx, input: CoverLetterHeadInput): Promise<CoverLetterHead | null> {
  if (!validCoverLetterHeadInput(input)) return null
  const where = { id: input.artifactId, userId: input.userId, jobId: input.jobId, artifactType: "cover_letter", lifecycle: "draft" as const, version: input.version, hash: input.contentHash }
  if (!tenantRlsEnabled()) {
    const row = await tx.agentArtifact.findFirst({ where, select: { id: true, content: true } })
    return row?.id === input.artifactId ? row : null
  }
  if (currentTenantUserId() !== input.userId || !isTenantContextAuthenticated(input.userId)) return null
  try {
    const rows = await tx.$queryRaw<CoverLetterHead[]>`
      SELECT artifact.id, artifact.content
      FROM app_private.app_read_owned_cover_letter_head(${input.userId}, ${input.artifactId}, ${input.jobId}, ${input.version}::integer, ${input.contentHash}) AS artifact
    `
    return rows.length === 1 && rows[0]?.id === input.artifactId ? rows[0] : null
  } catch {
    return null
  }
}

export async function readOwnedReviewedCoverLetterVersion(tx: Tx, input: ReviewedCoverLetterVersionInput): Promise<ReviewedCoverLetterVersion | null> {
  if (!validReviewedCoverLetterVersionInput(input)) return null
  const where = { artifactId: input.artifactId, version: input.version, userId: input.userId, sessionId: input.sessionId,
    jobId: input.jobId, artifactType: "cover_letter", contentHash: input.contentHash, sourceDigest: input.sourceDigest,
    taskId: input.writerTaskId }
  if (!tenantRlsEnabled()) {
    const row = await tx.agentArtifactVersion.findFirst({ where, select: { content: true, reviews: {
      where: { userId: input.userId, sessionId: input.sessionId, jobId: input.jobId, artifactId: input.artifactId,
        version: input.version, contentHash: input.contentHash, sourceDigest: input.sourceDigest,
        currentSourceDigest: input.sourceDigest, status: "passed", taskId: input.reviewerTaskId,
        toolCallId: input.reviewerToolCallId, reviewHash: input.reviewHash },
      take: 2, select: { id: true },
    } } })
    return row?.reviews.length === 1 ? { content: row.content } : null
  }
  if (currentTenantUserId() !== input.userId || !isTenantContextAuthenticated(input.userId)) return null
  try {
    const rows = await tx.$queryRaw<ReviewedCoverLetterVersion[]>`
      SELECT material.content
      FROM app_private.app_read_owned_reviewed_cover_letter_version(
        ${input.userId}, ${input.sessionId}, ${input.jobId}, ${input.artifactId}, ${input.version}::integer,
        ${input.contentHash}, ${input.sourceDigest}, ${input.writerTaskId}, ${input.reviewerTaskId},
        ${input.reviewerToolCallId}, ${input.reviewHash}) AS material
    `
    return rows.length === 1 && typeof rows[0]?.content === "string" ? rows[0] : null
  } catch {
    return null
  }
}

function validApplicationArtifactInput(input: ApplicationArtifactInput): boolean {
  return validUserId(input.userId) && validId(input.applicationTaskId) && validId(input.jobId)
    && isApplicationSubmissionManifest(input.manifest)
    && /^sha256:[a-f0-9]{64}$/.test(input.expectedHash)
    && /^sha256:[a-f0-9]{64}$/.test(input.constraintHash)
    && hashArtifactContent(input.manifest) === input.expectedHash
    && input.manifest.applicationTaskId === input.applicationTaskId
    && input.manifest.jobId === input.jobId
}

function validApplicationArtifact(row: ApplicationArtifactRow, input: ApplicationArtifactInput): boolean {
  const id = "application:" + input.applicationTaskId, ref = "application-task:" + input.applicationTaskId
  return row.id === id && row.userId === input.userId && row.jobId === input.jobId
    && row.artifactType === "application" && row.lifecycle === "base" && row.baseId === id
    && row.baseHash === input.expectedHash && row.hash === input.expectedHash && row.version === 1 && row.previousHash === null
    && row.constraintHash === input.constraintHash && row.provenanceRefs.length === 1 && row.provenanceRefs[0] === ref
    && row.evidenceRefs.length === 1 && row.evidenceRefs[0] === ref && isApplicationSubmissionManifest(row.content)
    && hashArtifactContent(row.content) === input.expectedHash && canonicalJson(row.content) === canonicalJson(input.manifest)
}

function validCoverLetterHeadInput(input: CoverLetterHeadInput): boolean {
  return validUserId(input.userId) && validId(input.artifactId) && validId(input.jobId)
    && Number.isSafeInteger(input.version) && input.version > 0 && /^sha256:[a-f0-9]{64}$/.test(input.contentHash)
}

function validReviewedCoverLetterVersionInput(input: ReviewedCoverLetterVersionInput): boolean {
  return validUserId(input.userId) && [input.sessionId, input.jobId, input.artifactId, input.writerTaskId,
    input.reviewerTaskId, input.reviewerToolCallId].every(validId)
    && Number.isSafeInteger(input.version) && input.version > 0
    && [input.contentHash, input.sourceDigest, input.reviewHash].every(value => /^sha256:[a-f0-9]{64}$/.test(value))
}

function validUserId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

function validId(value: string): boolean {
  return value.length > 0 && value.length <= 256 && value.trim() === value
}
