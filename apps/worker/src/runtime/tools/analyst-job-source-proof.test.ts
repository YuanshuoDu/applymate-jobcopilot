import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"

const flags = vi.hoisted(() => ({ resolve: vi.fn(() => ({ objectiveTailorWavesEnabled: false })) }))
vi.mock("../production-agent-flags.js", () => ({ resolveProductionAgentFlags: flags.resolve }))

import type { ExecutionOwner } from "../execution-owner.js"
import {
  bindTaskJobSourceProof,
  captureTaskJobSourceProof,
  consumeTaskJobSourceProof,
  objectiveTailorWavesSourceProofWritesEnabled,
  rememberTaskJobSourceRequest,
  type TaskJobSourceProofDraft,
} from "./analyst-job-source-proof.js"
import { redactJobReadOutput } from "./job-read-output-redaction.js"
import {
  ANALYST_JOB_SOURCE_PROOF_SCHEMA,
  analystJobSourceMaterialDigest,
  jobSourceMaterialDigest,
  SCOUT_JOB_SOURCE_PROOF_SCHEMA,
  type ScoutJobSourceProofCall,
} from "./job-source-proof.js"
import { canonicalTaskGraphJson } from "../subagents/task-graph-snapshot.js"

const jobId = "c123456789012345678901234"
function job(description = "Contact alice@example.test about role"): Record<string, unknown> {
  return { id: jobId, company: "Example", role: "Engineer", location: "Dublin", status: "saved", score: 5,
    url: "https://jobs.example/1", source: "greenhouse", salary: null, description, keywords: "typescript" }
}
function call(patch: Partial<ScoutJobSourceProofCall> = {}): ScoutJobSourceProofCall {
  return { id: "analyst-call-1", toolName: "jobs.get", toolVersion: "1", scope: { userId: "user-1" },
    sessionId: "session-1", turnId: "turn-1", stepId: "step-1", taskId: "analyst-1", rootTaskId: "root-1",
    actorRole: "subagent", ownerId: "worker-1", attemptCount: 2, ...patch }
}
function analystResolver(patch: Partial<{ role: string; taskType: string; status: string; attemptCount: number;
  interruptRequestedAt: Date | null; leaseOwner: string; ownerId: string; signal: AbortSignal }> = {}) {
  const lease = { id: "analyst-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
    role: "analyst", taskType: "job_analysis", status: "running", interruptRequestedAt: null, leaseOwner: "worker-1",
    ownerId: "worker-1", attemptCount: 2, signal: new AbortController().signal, ...patch }
  return () => ({ kind: "task", lease }) as unknown as ExecutionOwner
}

beforeEach(() => flags.resolve.mockReset().mockReturnValue({ objectiveTailorWavesEnabled: false }))

describe("private Objective Analyst Job source proof", () => {
  it("hashes the exact nine raw fields under a separate Analyst domain without changing Scout bytes", () => {
    const raw = job("Contact alice@example.test about role")
    const changed = job("Contact recruiter@example.test about role")
    expect(redactJobReadOutput("jobs.get", { job: raw })).toEqual(redactJobReadOutput("jobs.get", { job: changed }))
    expect(analystJobSourceMaterialDigest(raw)).not.toBe(analystJobSourceMaterialDigest(changed))
    expect(analystJobSourceMaterialDigest(raw)).toMatch(/^[a-f0-9]{64}$/)
    expect(analystJobSourceMaterialDigest({ ...raw, score: 9, status: "applied" })).toBe(analystJobSourceMaterialDigest(raw))
    const material = { id: raw.id, company: raw.company, description: raw.description, keywords: raw.keywords,
      location: raw.location, role: raw.role, salary: raw.salary, source: raw.source, url: raw.url }
    expect(jobSourceMaterialDigest(raw)).toBe(createHash("sha256")
      .update(`${SCOUT_JOB_SOURCE_PROOF_SCHEMA}\0${canonicalTaskGraphJson(material)}`, "utf8").digest("hex"))
    expect(analystJobSourceMaterialDigest(raw)).not.toBe(jobSourceMaterialDigest(raw))
    expect(ANALYST_JOB_SOURCE_PROOF_SCHEMA).toBe("agent-harness.v2.analyst-job-source-proof.v1")
  })

  it("requires the server waves flag, exact Analyst lease and matching jobs.get result", () => {
    const sourceCall = call(), owner = analystResolver()
    rememberTaskJobSourceRequest(sourceCall, { jobId }, owner)
    expect(captureTaskJobSourceProof(sourceCall, { job: job() }, owner)).toBeNull()
    flags.resolve.mockReturnValue({ objectiveTailorWavesEnabled: true })
    for (const patch of [{ role: "scout" }, { taskType: "scheduled_application_prepare" }, { status: "queued" },
      { interruptRequestedAt: new Date() }, { leaseOwner: "other-worker" }]) {
      const invalid = call({ id: `invalid-${Object.keys(patch)[0]}` })
      const resolve = analystResolver(patch)
      rememberTaskJobSourceRequest(invalid, { jobId }, resolve)
      expect(captureTaskJobSourceProof(invalid, { job: job() }, resolve)).toBeNull()
    }
    const wrongJob = call({ id: "wrong-job-result" })
    rememberTaskJobSourceRequest(wrongJob, { jobId }, owner)
    expect(captureTaskJobSourceProof(wrongJob, { job: { ...job(), id: "c234567890123456789012345" } }, owner)).toBeNull()
    const wrongTask = call({ id: "wrong-task-type" }), wrongOwner = analystResolver({ taskType: "research" })
    rememberTaskJobSourceRequest(wrongTask, { jobId }, wrongOwner)
    expect(captureTaskJobSourceProof(wrongTask, { job: job() }, wrongOwner)).toBeNull()
  })

  it("binds one private proof to the exact safe result and execution identity", () => {
    flags.resolve.mockReturnValue({ objectiveTailorWavesEnabled: true })
    const sourceCall = call(), owner = analystResolver()
    const raw = job("Contact alice@example.test about role")
    rememberTaskJobSourceRequest(sourceCall, { jobId }, owner)
    const proof = captureTaskJobSourceProof(sourceCall, { job: raw }, owner)
    if (!proof) throw new Error("expected Analyst proof")
    expect(proof).toMatchObject({ schemaVersion: ANALYST_JOB_SOURCE_PROOF_SCHEMA, jobId,
      materialDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(JSON.stringify(proof)).not.toContain("alice@example.test")
    const safeResult = redactJobReadOutput("jobs.get", { job: raw })
    bindTaskJobSourceProof(safeResult, sourceCall, proof)
    expect(consumeTaskJobSourceProof(safeResult, sourceCall)).toEqual(proof)
    expect(consumeTaskJobSourceProof(safeResult, sourceCall)).toBeNull()

    const mismatched = call({ id: "different-call" })
    rememberTaskJobSourceRequest(mismatched, { jobId }, owner)
    const draft = captureTaskJobSourceProof(mismatched, { job: job() }, owner) as TaskJobSourceProofDraft | null
    if (!draft) throw new Error("expected second Analyst proof")
    bindTaskJobSourceProof({ job: { id: jobId }, extra: true }, mismatched, draft)
    expect(consumeTaskJobSourceProof({ job: { id: jobId } }, mismatched)).toBeNull()
    expect(consumeTaskJobSourceProof(safeResult, call({ ownerId: "foreign-worker" }))).toBeNull()
  })
})
