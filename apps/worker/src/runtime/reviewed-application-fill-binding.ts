import { randomUUID } from "node:crypto"
import type { PoolClient } from "pg"
import {
  parseReviewedApplicationFillBrowserStartEvent,
  parseReviewedApplicationFillSource,
  REVIEWED_APPLICATION_FILL_BROWSER_START_SCHEMA,
  type ReviewedApplicationFillSourceSelection,
} from "@jobcopilot/shared"
import type { SelectedJobReviewedArtifact } from "./selected-job-reviewed-artifact-read.js"
import type { SubagentLease } from "./subagents/types.js"

const BINDING_BODY = "Reviewed application material bound to browser-start attempt."

export type ReviewedApplicationFillSelector = ReviewedApplicationFillSourceSelection

export type BrowserStartClaim = Readonly<{ status: "claimed"; reviewedMaterial?: SelectedJobReviewedArtifact }>
  | Readonly<{ status: "already_started" | "stale" | "conflict" }>

export const reviewedApplicationFillSelector = parseReviewedApplicationFillSource

export async function readCurrentReviewedFillMaterial(
  client: Pick<PoolClient, "query">,
  input: { userId: string; sessionId: string; jobId: string; sourceTurnId: string },
): Promise<SelectedJobReviewedArtifact | null> {
  const { readSelectedJobReviewedArtifactWithClient } = await import("./selected-job-reviewed-artifact-read.js")
  const proof = await readSelectedJobReviewedArtifactWithClient(client, input)
  return proof?.jobId === input.jobId && proof.sourceTurnId === input.sourceTurnId ? proof : null
}

export async function insertReviewedFillBrowserStartBinding(
  client: Pick<PoolClient, "query">,
  lease: SubagentLease,
  applicationTaskId: string,
  proof: SelectedJobReviewedArtifact,
): Promise<boolean> {
  const data = {
    schemaVersion: REVIEWED_APPLICATION_FILL_BROWSER_START_SCHEMA,
    userId: lease.userId,
    sessionId: lease.sessionId,
    fillTurnId: lease.turnId,
    jobId: proof.jobId,
    applicationTaskId,
    fillerTaskId: lease.id,
    attemptCount: lease.attemptCount,
    leaseOwner: lease.ownerId,
    leaseExpiresAt: lease.leaseExpiresAt.toISOString(),
    sourceTurnId: proof.sourceTurnId,
    rootTaskId: proof.rootTaskId,
    graphRevision: proof.graphRevision,
    writerTaskId: proof.writerTaskId,
    reviewerTaskId: proof.reviewerTaskId,
    reviewerToolCallId: proof.reviewerToolCallId,
    reviewHash: proof.reviewHash,
    artifactId: proof.artifactId,
    version: proof.version,
    contentHash: proof.contentHash,
    sourceDigest: proof.sourceDigest,
  }
  if (!parseReviewedApplicationFillBrowserStartEvent(data)) return false
  const inserted = await client.query(
    `INSERT INTO "application_task_events" ("id", "taskId", "type", "actor", "body", "data", "createdAt")
     VALUES ($1, $2, 'reviewed_application_fill_browser_started', 'worker', $3, $4::jsonb, NOW())`,
    [randomUUID(), applicationTaskId, BINDING_BODY, JSON.stringify(data)],
  )
  return inserted.rowCount === 1
}
