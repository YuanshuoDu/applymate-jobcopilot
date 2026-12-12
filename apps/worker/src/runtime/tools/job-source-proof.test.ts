import { describe, expect, it } from "vitest"

import type { ExecutionOwner } from "../execution-owner.js"
import { redactJobReadOutput } from "./job-read-output-redaction.js"
import {
  bindScoutJobSourceProof,
  captureScoutJobSourceProof,
  consumeScoutJobSourceProof,
  jobSourceMaterialDigest,
  rememberScoutJobSourceRequest,
  SCOUT_JOB_SOURCE_PROOF_SCHEMA,
  type ScoutJobSourceProofCall,
} from "./job-source-proof.js"

const jobId = "c123456789012345678901234"
function job(description = "Product engineer role"): Record<string, unknown> {
  return { id: jobId, company: "Example", role: "Engineer", location: "Dublin", status: "saved", score: 5,
    url: "https://jobs.example/1", source: "greenhouse", salary: null, description, keywords: "typescript" }
}
function call(patch: Partial<ScoutJobSourceProofCall> = {}): ScoutJobSourceProofCall {
  return { id: "tool-call-1", toolName: "jobs.get", toolVersion: "1", scope: { userId: "user-1" },
    sessionId: "session-1", turnId: "turn-1", stepId: "step-1", taskId: "scout-1", rootTaskId: "root-1", actorRole: "subagent",
    ownerId: "worker-1", attemptCount: 1, ...patch }
}
function scoutResolver(patch: Partial<{ role: string; taskType: string; status: string; attemptCount: number;
  interruptRequestedAt: Date | null; leaseOwner: string; ownerId: string; signal: AbortSignal }> = {}) {
  const changes = patch
  const owner = { kind: "task", lease: { id: "scout-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
    role: "scout", taskType: "job_discovery", status: "running", interruptRequestedAt: null, leaseOwner: "worker-1", ownerId: "worker-1",
    attemptCount: 1, signal: new AbortController().signal, ...changes } }
  return () => owner as unknown as ExecutionOwner
}

describe("private Scout Job source proof", () => {
  it("detects raw source changes that produce identical public redaction", () => {
    const first = job("Contact alice@example.test about compensation")
    const changedPrivateValue = job("Contact recruiter@example.test about compensation")
    expect(redactJobReadOutput("jobs.get", { job: first })).toEqual(redactJobReadOutput("jobs.get", { job: changedPrivateValue }))
    expect(jobSourceMaterialDigest(first)).not.toBe(jobSourceMaterialDigest(changedPrivateValue))
    expect(jobSourceMaterialDigest({ ...first, status: "applied", score: 9 })).toBe(jobSourceMaterialDigest(first))
  })

  it("captures only the exact started Scout request and closed, matching Job result", () => {
    const scout = call()
    const resolveOwner = scoutResolver()
    rememberScoutJobSourceRequest(scout, { jobId }, resolveOwner)
    const proof = captureScoutJobSourceProof(scout, { job: job() }, resolveOwner)
    expect(proof).toEqual({ schemaVersion: SCOUT_JOB_SOURCE_PROOF_SCHEMA, jobId, materialDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(JSON.stringify(proof)).not.toContain("Product engineer role")

    const otherJob = call({ id: "other-call" })
    rememberScoutJobSourceRequest(otherJob, { jobId }, resolveOwner)
    expect(captureScoutJobSourceProof(otherJob, { job: { ...job(), id: "c234567890123456789012345" } }, resolveOwner)).toBeNull()
    const malformed = call({ id: "malformed-call" })
    rememberScoutJobSourceRequest(malformed, { jobId }, resolveOwner)
    expect(captureScoutJobSourceProof(malformed, { job: { ...job(), extra: "not in JobRecord" } }, resolveOwner)).toBeNull()
    expect(captureScoutJobSourceProof(call({ id: "no-started-request" }), { job: job() }, resolveOwner)).toBeNull()
  })

  it.each([
    ["orchestrator", call({ actorRole: "orchestrator" })],
    ["wrong version", call({ toolVersion: "2" })],
    ["root task", call({ taskId: "root-1" })],
  ])("does not issue a proof for %s", (_label, invalidCall) => {
    rememberScoutJobSourceRequest(invalidCall, { jobId }, scoutResolver())
    expect(captureScoutJobSourceProof(invalidCall, { job: job() }, scoutResolver())).toBeNull()
  })

  it("binds the draft only to the exact inline result or valid archive reference and consumes it once", () => {
    const sourceCall = call(), resolveOwner = scoutResolver()
    const inline = redactJobReadOutput("jobs.get", { job: job() })
    rememberScoutJobSourceRequest(sourceCall, { jobId }, resolveOwner)
    const captured = captureScoutJobSourceProof(sourceCall, { job: job() }, resolveOwner)
    if (!captured) throw new Error("expected private proof")
    bindScoutJobSourceProof(inline, sourceCall, captured)
    expect(consumeScoutJobSourceProof(inline, sourceCall)).toEqual(captured)
    expect(consumeScoutJobSourceProof(inline, sourceCall)).toBeNull()

    const archiveCall = call({ id: "archive-call" })
    const reference = { $ref: "reference-1", sizeBytes: 9000, sha256: "b".repeat(64) }
    const archiveOwner = scoutResolver()
    rememberScoutJobSourceRequest(archiveCall, { jobId }, archiveOwner)
    const archiveProof = captureScoutJobSourceProof(archiveCall, { job: job() }, archiveOwner)
    if (!archiveProof) throw new Error("expected archived private proof")
    bindScoutJobSourceProof(reference, archiveCall, archiveProof)
    expect(consumeScoutJobSourceProof(reference, archiveCall)).toEqual(archiveProof)
    const invalidCall = call({ id: "invalid-call" })
    const invalidReference = { $ref: "reference-2", sizeBytes: 9000, sha256: "not-a-digest" }
    rememberScoutJobSourceRequest(invalidCall, { jobId }, scoutResolver())
    const invalidProof = captureScoutJobSourceProof(invalidCall, { job: job() }, scoutResolver())
    if (!invalidProof) throw new Error("expected proof for invalid ref test")
    bindScoutJobSourceProof(invalidReference, invalidCall, invalidProof)
    expect(consumeScoutJobSourceProof(invalidReference, invalidCall)).toBeNull()
  })

  it("rejects a different call binding and never carries proof into JSON output", () => {
    const sourceCall = call(), resolveOwner = scoutResolver()
    const inline = redactJobReadOutput("jobs.get", { job: job("Contact source@example.test") })
    rememberScoutJobSourceRequest(sourceCall, { jobId }, resolveOwner)
    const captured = captureScoutJobSourceProof(sourceCall, { job: job("Contact source@example.test") }, resolveOwner)
    if (!captured) throw new Error("expected private proof")
    bindScoutJobSourceProof(inline, sourceCall, captured)
    expect(consumeScoutJobSourceProof(inline, call({ id: "other-call" }))).toBeNull()
    expect(JSON.stringify(inline)).not.toContain("materialDigest")
    expect(JSON.stringify(inline)).not.toContain("source@example.test")
  })

  it("requires a current owner-resolved Scout attempt at start and completion", () => {
    const noOwner = call({ id: "missing-owner" })
    rememberScoutJobSourceRequest(noOwner, { jobId })
    expect(captureScoutJobSourceProof(noOwner, { job: job() }, scoutResolver())).toBeNull()

    const changedAttempt = call({ id: "changed-attempt" }), attempts = [scoutResolver(), scoutResolver({ attemptCount: 2 })]
    const resolveChangingAttempt = () => attempts.shift()!()
    rememberScoutJobSourceRequest(changedAttempt, { jobId }, resolveChangingAttempt)
    expect(captureScoutJobSourceProof(changedAttempt, { job: job() }, resolveChangingAttempt)).toBeNull()

    const interrupted = call({ id: "interrupted-owner" }), interruptedResolver = scoutResolver({ interruptRequestedAt: new Date() })
    rememberScoutJobSourceRequest(interrupted, { jobId }, interruptedResolver)
    expect(captureScoutJobSourceProof(interrupted, { job: job() }, interruptedResolver)).toBeNull()
  })
})
