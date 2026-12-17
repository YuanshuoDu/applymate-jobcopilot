import { describe, expect, it, vi } from "vitest"
import type { ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import {
  createSettledApprovedFillTerminalAdmission, matchesSettledApprovedFillTerminalNomination,
  settledApprovedFillTerminalAdmissionData, settledApprovedFillTerminalInputMatches,
  type SettledApprovedFillTerminalNomination,
} from "./settled-approved-fill-terminal-admission.js"

const lease = {
  turnId: "fill-turn-1", sessionId: "session-1", userId: "user-1", ownerId: "worker-1", leaseVersion: 4,
  leaseStartedAt: new Date("2026-12-01T10:00:00.000Z"), leaseExpiresAt: new Date("2026-12-01T10:01:00.000Z"),
}
const nomination: SettledApprovedFillTerminalNomination = {
  schemaVersion: "agent-harness.v2.approved-fill-terminal-nomination.v1", applicationTaskId: "application-1", jobId: "job-1",
  fillerTaskId: "filler-1", fillerAttemptCount: 1,
  sourceTurnId: "source-turn-1", sourceGraphRevision: 3, sourceRootTaskId: "source-root-1", writerTaskId: "writer-1",
  reviewerTaskId: "reviewer-1", reviewerToolCallId: "review-call-1", reviewHash: `sha256:${"a".repeat(64)}`,
  reviewedArtifactId: "artifact-1", reviewedArtifactVersion: 2, reviewedContentHash: `sha256:${"b".repeat(64)}`,
  sourceDigest: `sha256:${"c".repeat(64)}`, artifactHash: "d".repeat(64), approvalId: "approval-1", approvalRevision: 5,
  approvalScopeHash: "e".repeat(64), approvalConsumedAt: "2026-12-01T10:00:10.000Z", materialHash: "f".repeat(64),
  answersHash: "0".repeat(64), workerTaskId: "worker-task-1", outboxId: "outbox-1",
  outboxPublishedAt: "2026-12-01T10:00:11.000Z", queuedEventId: "queued-1",
  submissionAttemptId: "attempt-1", executionId: "execution-1", startedEventId: "started-1", settledEventId: "settled-1",
  terminalEventId: "terminal-1", terminalState: "completed", attemptsMade: 1, attempts: 2,
}
const proof: ApprovedFillSettledTerminalProof = {
  ...nomination, schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1",
  userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId, rootTaskId: "root-1",
  turnOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion, turnLeaseStartedAt: lease.leaseStartedAt.toISOString(),
  turnLeaseExpiresAt: lease.leaseExpiresAt.toISOString(), rootAttemptCount: 1, submittedResponsePresent: true,
}
function create() {
  return createSettledApprovedFillTerminalAdmission({ nomination, lease, rootTaskId: proof.rootTaskId,
    approvals: { inspectSubmissionInTransaction: vi.fn() }, ordinal: 3, inputThroughSequence: 4n,
    stepCount: 2, toolCallCount: 1, usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 } })
}

describe("settled approved Fill terminal admission", () => {
  it("creates a private exact descriptor with only fixed local Worker outcome text", () => {
    const descriptor = create()
    const data = settledApprovedFillTerminalAdmissionData(descriptor)
    expect(data).toBeDefined()
    expect(Object.isFrozen(data)).toBe(true)
    expect(Object.isFrozen(data?.terminal)).toBe(true)
    expect(Object.isFrozen(data?.terminal.finalContent)).toBe(true)
    expect(data?.nomination).toEqual(nomination)
    expect("proof" in (data ?? {})).toBe(false)
    expect(JSON.stringify(descriptor)).toBe("{}")
    expect(data?.response).toContain("The Worker recorded the application submission as completed.")
    expect(data?.response).not.toContain("employer")
    const finalContent = JSON.parse(JSON.stringify(data?.terminal.finalContent)) as Record<string, unknown>
    expect(Object.keys(finalContent).sort()).toEqual(["final", "text"])
    expect(finalContent.text).toBe("The Worker recorded the application submission as completed.")
    for (const secret of [proof.userId, proof.sessionId, proof.jobId, proof.applicationTaskId, proof.approvalId, proof.artifactHash]) {
      expect(data?.response.includes(secret)).toBe(false)
      expect(JSON.stringify(data?.terminal.finalContent).includes(secret)).toBe(false)
    }
  })

  it("binds every terminal field and rejects altered or reconstructed descriptors", () => {
    const descriptor = create(), data = settledApprovedFillTerminalAdmissionData(descriptor)!
    expect(settledApprovedFillTerminalInputMatches(descriptor, data.terminal, data.response)).toBe(true)
    expect(settledApprovedFillTerminalInputMatches(descriptor, { ...data.terminal, response: "foreign" } as never, data.response)).toBe(false)
    expect(settledApprovedFillTerminalInputMatches(descriptor, { ...data.terminal, toolCallCount: 2 }, data.response)).toBe(false)
    expect(settledApprovedFillTerminalAdmissionData(JSON.parse(JSON.stringify(descriptor)))).toBeUndefined()
  })

  it("admits only a post-rebind full proof matching the nominated application and material", () => {
    expect(matchesSettledApprovedFillTerminalNomination(nomination, proof, lease, "root-1")).toBe(true)
    expect(matchesSettledApprovedFillTerminalNomination(nomination, { ...proof, materialHash: "9".repeat(64) }, lease, "root-1")).toBe(false)
    expect(matchesSettledApprovedFillTerminalNomination(nomination, { ...proof, terminalEventId: "different-observation" }, lease, "root-1")).toBe(false)
    expect(matchesSettledApprovedFillTerminalNomination(nomination, { ...proof, attemptsMade: 2 }, lease, "root-1")).toBe(false)
    expect(matchesSettledApprovedFillTerminalNomination(nomination, proof, lease, "other-root")).toBe(false)
    expect(matchesSettledApprovedFillTerminalNomination(nomination, { ...proof, turnLeaseVersion: 3 }, lease, "root-1")).toBe(false)
  })

  it.each([
    { nomination: { ...nomination, extra: "unrecognized" }, lease, rootTaskId: proof.rootTaskId },
    { nomination: { ...nomination, sourceDigest: "c".repeat(64) }, lease, rootTaskId: proof.rootTaskId },
    { nomination, lease: { ...lease, ownerId: "" }, rootTaskId: proof.rootTaskId },
    { nomination, lease: { ...lease, leaseExpiresAt: new Date("2026-12-01T09:59:00.000Z") }, rootTaskId: proof.rootTaskId },
  ])("rejects malformed nomination or lease", invalid => {
    expect(() => createSettledApprovedFillTerminalAdmission({ ...invalid,
      approvals: { inspectSubmissionInTransaction: vi.fn() }, ordinal: 1, inputThroughSequence: 0n,
      stepCount: 0, toolCallCount: 0, usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 } } as never)).toThrow()
  })
})
