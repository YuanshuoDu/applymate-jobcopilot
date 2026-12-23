import type { Locator, Page } from "playwright-core"
import { describe, expect, it, vi } from "vitest"
import { hashReviewedApplicationMaterialProof, parseReviewedApplicationFillBrowserStartEvent } from "@jobcopilot/shared"
import type { HarnessResult } from "../../harness/agent-harness.js"
import type { SelectedJobReviewedArtifact } from "../selected-job-reviewed-artifact-read.js"
import { captureReviewedCoverLetter, matchesReviewedApplicationFillReadback, reviewedMaterialWasFilled } from "./application-fill-reviewed-readback.js"
import type { SubagentLease } from "./types.js"

const proof: SelectedJobReviewedArtifact = {
  sourceTurnId: "source-turn", rootTaskId: "root", graphRevision: 7, jobId: "job",
  writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "receipt", artifactId: "artifact", version: 3,
  reviewHash: `sha256:${"a".repeat(64)}`, contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: `sha256:${"c".repeat(64)}`,
  content: "Exact approved body.\nSecond line.",
}
const lease = {
  id: "filler", userId: "user", sessionId: "session", turnId: "fill-turn", attemptCount: 2,
  leaseOwner: "worker", ownerId: "worker", leaseExpiresAt: new Date("2099-01-02T03:04:05.001Z"),
  role: "application_filler", taskType: "application_fill_for_review", status: "running",
  interruptRequestedAt: null, signal: new AbortController().signal,
} as SubagentLease

const result: HarnessResult = {
  status: "manual", error: null, durationMs: 1, reviewReady: true,
  log: [{ field: "coverLetter", selector: "#reviewed-letter", action: "fill", phase: "completed" }],
}

function browser(input: { value?: string; count?: number; tagName?: string; type?: string; visible?: boolean } = {}) {
  const element = { tagName: input.tagName ?? "TEXTAREA", value: input.value ?? proof.content, type: input.type }
  const field = {
    count: vi.fn(async () => input.count ?? 1),
    isVisible: vi.fn(async () => input.visible ?? true),
    evaluate: vi.fn(async (read: (el: Element) => unknown) => read(element as unknown as Element)),
  }
  const locator = vi.fn(() => field)
  return { page: { locator } as unknown as Pick<Page, "locator">, locator, field }
}

describe("reviewedMaterialWasFilled", () => {
  it("attests the exact observed field and attempt in process without including the body", async () => {
    const { content, ...identity } = proof
    const reviewedCoverLetterHash = await hashReviewedApplicationMaterialProof(identity)
    const binding = parseReviewedApplicationFillBrowserStartEvent({
      schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1",
      userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId, applicationTaskId: "application",
      fillerTaskId: lease.id, attemptCount: lease.attemptCount, leaseOwner: lease.ownerId, leaseExpiresAt: lease.leaseExpiresAt.toISOString(),
      ...identity,
    })
    expect(binding).not.toBeNull()
    if (!binding || !reviewedCoverLetterHash) throw new Error("Invalid test binding")
    const { page, locator, field } = browser()
    const readback = await reviewedMaterialWasFilled(page, result, proof, lease, "application")
    expect(readback).toMatchObject({
      schemaVersion: "agent-harness.v2.reviewed-application-fill-readback.v1",
      userId: "user", sessionId: "session", fillTurnId: "fill-turn", applicationTaskId: "application",
      jobId: "job", fillerTaskId: "filler", attemptCount: 2, leaseOwner: "worker", leaseExpiresAt: "2099-01-02T03:04:05.001Z",
      sourceTurnId: "source-turn", reviewedCoverLetterHash,
    })
    expect(JSON.stringify(readback)).not.toContain("Exact approved body")
    expect(locator).toHaveBeenCalledExactlyOnceWith("#reviewed-letter")
    expect(field.evaluate).toHaveBeenCalledOnce()
    if (!readback) throw new Error("Expected readback")
    expect(matchesReviewedApplicationFillReadback(readback, binding, reviewedCoverLetterHash, content)).toBe(true)
    expect(matchesReviewedApplicationFillReadback({ ...readback }, binding, reviewedCoverLetterHash, content)).toBe(false)
    expect(matchesReviewedApplicationFillReadback(readback, binding, reviewedCoverLetterHash, "changed current content")).toBe(false)
    expect(matchesReviewedApplicationFillReadback(readback, { ...binding, attemptCount: 3 }, reviewedCoverLetterHash, content)).toBe(false)
  })

  it.each([
    { count: 0 },
    { count: 2 },
    { visible: false },
    { value: "Legacy draft" },
    { value: `${proof.content} ` },
    { tagName: "DIV" },
    { tagName: "INPUT", type: "hidden" },
    { tagName: "INPUT", type: "file" },
  ])("rejects a missing, imprecise, or unsupported DOM readback %#", async input => {
    expect(await reviewedMaterialWasFilled(browser(input).page, result, proof, lease, "application")).toBeNull()
  })

  it.each([
    { reviewReady: false },
    { status: "submitted" as const },
    { classification: "cancelled" as const },
    { classification: "browser_crash" as const },
    { log: [] },
    { log: [{ field: "coverLetter", selector: ".letter", action: "fill", phase: "started" }] },
    { log: [{ field: "coverLetter", selector: "", action: "fill" }] },
    { log: [...result.log!, { field: "coverLetter", selector: "#other", action: "fill" }] },
  ])("rejects an incomplete, ambiguous or non-fill result %# without accessing the page", async override => {
    const { page, locator } = browser()
    expect(await reviewedMaterialWasFilled(page, { ...result, ...override }, proof, lease, "application")).toBeNull()
    expect(locator).not.toHaveBeenCalled()
  })

  it("reads only the captured write locator and requires its exact logged selector", async () => {
    const { field } = browser();
    const fields = { selector: "#reviewed-letter", locator: field as unknown as Locator };
    const capture = captureReviewedCoverLetter(proof, lease, "application");
    expect(await capture.readback(result)).toBeNull();
    capture.delivery.onFilled(fields);
    await expect(capture.readback(result)).resolves.toMatchObject({ applicationTaskId: "application", sourceTurnId: proof.sourceTurnId });
    expect(field.evaluate).toHaveBeenCalledOnce();
    await expect(capture.readback({ ...result, log: [{ field: "coverLetter", selector: "#unrelated", action: "fill" }] }))
      .resolves.toBeNull();
    expect(field.evaluate).toHaveBeenCalledOnce();
    capture.delivery.onFilled(fields);
    expect(await capture.readback(result)).toBeNull();
  });

  it("rejects a field read failure or an abort during the read", async () => {
    const failed = browser()
    failed.field.evaluate.mockRejectedValue(new Error("field detached"))
    expect(await reviewedMaterialWasFilled(failed.page, result, proof, lease, "application")).toBeNull()
    const controller = new AbortController()
    const aborted = browser()
    aborted.field.evaluate.mockImplementation(async () => {
      controller.abort()
      return proof.content
    })
    expect(await reviewedMaterialWasFilled(aborted.page, result, proof, { ...lease, signal: controller.signal }, "application")).toBeNull()
  })
})
