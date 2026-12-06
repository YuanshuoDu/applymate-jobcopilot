import type { Prisma } from "@prisma/client"

import { currentTenantUserId, isTenantContextAuthenticated, tenantRlsEnabled } from "@/lib/db/tenant-store"

type Tx = Prisma.TransactionClient
type ApplicationArtifactInput = Readonly<{ userId: string; applicationTaskId: string; jobId: string }>
type CoverLetterHeadInput = Readonly<{ userId: string; artifactId: string; jobId: string; version: number; contentHash: string }>
type CoverLetterHead = Readonly<{ id: string; content: Prisma.JsonValue }>

export async function hasOwnedApplicationArtifact(tx: Tx, input: ApplicationArtifactInput): Promise<boolean> {
  if (!validApplicationArtifactInput(input)) return false
  const id = "application:" + input.applicationTaskId
  if (!tenantRlsEnabled()) {
    const row = await tx.agentArtifact.findFirst({ where: { id, userId: input.userId, jobId: input.jobId }, select: { id: true } })
    return row?.id === id
  }
  if (currentTenantUserId() !== input.userId || !isTenantContextAuthenticated(input.userId)) return false
  try {
    const rows = await tx.$queryRaw<{ artifact_exists: boolean }[]>`
      SELECT app_private.app_has_owned_application_artifact(${input.userId}, ${input.applicationTaskId}, ${input.jobId}) AS artifact_exists
    `
    return rows.length === 1 && rows[0]?.artifact_exists === true
  } catch {
    return false
  }
}

export async function readOwnedCoverLetterHead(tx: Tx, input: CoverLetterHeadInput): Promise<CoverLetterHead | null> {
  if (!validCoverLetterHeadInput(input)) return null
  const where = { id: input.artifactId, userId: input.userId, jobId: input.jobId, artifactType: "cover_letter", lifecycle: "draft", version: input.version, hash: input.contentHash }
  if (!tenantRlsEnabled()) {
    const row = await tx.agentArtifact.findFirst({ where, select: { id: true, content: true } })
    return row?.id === input.artifactId ? row : null
  }
  if (currentTenantUserId() !== input.userId || !isTenantContextAuthenticated(input.userId)) return null
  try {
    const rows = await tx.$queryRaw<CoverLetterHead[]>`
      SELECT artifact.id, artifact.content
      FROM app_private.app_read_owned_cover_letter_head(${input.userId}, ${input.artifactId}, ${input.jobId}, ${input.version}, ${input.contentHash}) AS artifact
    `
    return rows.length === 1 && rows[0]?.id === input.artifactId ? rows[0] : null
  } catch {
    return null
  }
}

function validApplicationArtifactInput(input: ApplicationArtifactInput): boolean {
  return validUserId(input.userId) && validId(input.applicationTaskId) && validId(input.jobId)
}

function validCoverLetterHeadInput(input: CoverLetterHeadInput): boolean {
  return validUserId(input.userId) && validId(input.artifactId) && validId(input.jobId)
    && Number.isSafeInteger(input.version) && input.version > 0 && /^sha256:[a-f0-9]{64}$/.test(input.contentHash)
}

function validUserId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

function validId(value: string): boolean {
  return value.length > 0 && value.length <= 256 && value.trim() === value
}
