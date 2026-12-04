import type { Page } from "playwright-core"
import { hashReviewedApplicationMaterialProof, type ReviewedApplicationFillBrowserStartBinding } from "@jobcopilot/shared"
import type { ReviewedGreenhouseCoverLetter, ReviewedGreenhouseField } from "../../flows/greenhouse-flow.js"
import type { HarnessResult } from "../../harness/agent-harness.js"
import type { SelectedJobReviewedArtifact } from "../selected-job-reviewed-artifact-read.js"
import type { SubagentLease } from "./types.js"

const READBACK_SCHEMA = "agent-harness.v2.reviewed-application-fill-readback.v1"

export type ReviewedApplicationFillReadback = Readonly<{
  schemaVersion: typeof READBACK_SCHEMA
  userId: string
  sessionId: string
  fillTurnId: string
  applicationTaskId: string
  jobId: string
  fillerTaskId: string
  attemptCount: number
  leaseOwner: string
  leaseExpiresAt: string
  sourceTurnId: string
  reviewedCoverLetterHash: string
}>

const observedContent = new WeakMap<ReviewedApplicationFillReadback, string>()

/** Connects the one server-owned browser write to its final readback within the same page callback. */
export function captureReviewedCoverLetter(
  proof: SelectedJobReviewedArtifact, lease: SubagentLease, applicationTaskId: string,
) {
  let field: ReviewedGreenhouseField | null | undefined
  const delivery: ReviewedGreenhouseCoverLetter = {
    content: proof.content,
    signal: lease.signal,
    onFilled: target => { field = field === undefined ? target : null },
  }
  return {
    delivery,
    readback: (result: HarnessResult) => field
      ? reviewedMaterialWasFilled(field, result, proof, lease, applicationTaskId)
      : Promise.resolve(null),
  }
}

/** Attests the exact field observed on the current fill attempt inside the browser callback. */
export async function reviewedMaterialWasFilled(
  target: ReviewedGreenhouseField | Pick<Page, "locator">,
  result: HarnessResult,
  proof: SelectedJobReviewedArtifact,
  lease: SubagentLease,
  applicationTaskId: string,
): Promise<ReviewedApplicationFillReadback | null> {
  const turnId = lease.turnId
  if (result.status !== "manual" || result.reviewReady !== true || result.waitReason || result.classification !== undefined
    || lease.signal.aborted || lease.interruptRequestedAt || lease.role !== "application_filler"
    || lease.taskType !== "application_fill_for_review" || lease.status !== "running" || lease.leaseOwner !== lease.ownerId
    || !Number.isSafeInteger(lease.attemptCount) || lease.attemptCount < 1
    || !(lease.leaseExpiresAt instanceof Date) || !Number.isFinite(lease.leaseExpiresAt.getTime())
    || !turnId || !applicationTaskId || !proof.content) return null

  const selector = completedCoverLetterSelector(result.log)
  if (!selector) return null
  const { content, ...identity } = proof
  const reviewedCoverLetterHash = await hashReviewedApplicationMaterialProof(identity)
  if (!reviewedCoverLetterHash) return null
  try {
    if ("selector" in target && target.selector !== selector) return null
    const field = "selector" in target ? target.locator : target.locator(selector)
    if (await field.count() !== 1 || !await field.isVisible()) return null
    const value = await field.evaluate(element => {
      if (element.tagName === "TEXTAREA") return (element as HTMLTextAreaElement).value
      if (element.tagName === "INPUT" && (element as HTMLInputElement).type === "text") {
        return (element as HTMLInputElement).value
      }
      return null
    }, undefined, { timeout: 1_000 })
    if (value !== content || lease.signal.aborted) return null
  } catch {
    return null
  }

  const readback: ReviewedApplicationFillReadback = Object.freeze({
    schemaVersion: READBACK_SCHEMA,
    userId: lease.userId,
    sessionId: lease.sessionId,
    fillTurnId: turnId,
    applicationTaskId,
    jobId: proof.jobId,
    fillerTaskId: lease.id,
    attemptCount: lease.attemptCount,
    leaseOwner: lease.ownerId,
    leaseExpiresAt: lease.leaseExpiresAt.toISOString(),
    sourceTurnId: proof.sourceTurnId,
    reviewedCoverLetterHash,
  })
  observedContent.set(readback, content)
  return readback
}

/** Checks the in-process observation against the locked browser-start event and current source. */
export function matchesReviewedApplicationFillReadback(
  readback: ReviewedApplicationFillReadback | undefined,
  binding: ReviewedApplicationFillBrowserStartBinding,
  reviewedCoverLetterHash: string,
  currentContent: string,
): boolean {
  return readback !== undefined && observedContent.get(readback) === currentContent
    && readback.userId === binding.userId && readback.sessionId === binding.sessionId
    && readback.fillTurnId === binding.fillTurnId && readback.applicationTaskId === binding.applicationTaskId
    && readback.jobId === binding.jobId && readback.fillerTaskId === binding.fillerTaskId
    && readback.attemptCount === binding.attemptCount && readback.leaseOwner === binding.leaseOwner
    && readback.leaseExpiresAt === binding.leaseExpiresAt && readback.sourceTurnId === binding.proof.sourceTurnId
    && readback.reviewedCoverLetterHash === reviewedCoverLetterHash
}

function completedCoverLetterSelector(log: HarnessResult["log"]): string | null {
  const selectors = new Set<string>()
  for (const entry of log ?? []) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    if (item.field !== "coverLetter" || (item.action !== "fill" && item.action !== "replay-fill")
      || (item.phase !== undefined && item.phase !== "completed")) continue
    if (typeof item.selector !== "string" || !item.selector.trim() || item.selector.length > 2_048) return null
    selectors.add(item.selector)
  }
  return selectors.size === 1 ? selectors.values().next().value ?? null : null
}
