import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import {
  bindReviewedApplicationSubmissionMaterial, buildAgentSelectedJobMaterial, buildApplicationSubmissionManifest, hashAgentReceiptValue,
  hashApplicationSubmissionMaterial,
} from "@jobcopilot/shared"
import type { ApplicationSubmitIdentity } from "../queue/application-submit-fence.js"
import { readSelectedJobReviewedArtifactWithClient, type SelectedJobReviewedArtifact } from "../runtime/selected-job-reviewed-artifact-read.js"
import { hashArtifactContent } from "../runtime/subagents/artifact-adapters.js"
import {
  createCompletedFillSubmitReservationBinding, readCompletedFillSubmitReservationScope, type CompletedFillSubmitReservationBinding,
  hasReviewedSubmissionArtifact, hasReviewedSubmissionEvidence, readReviewedApplicationSubmitMaterial,
  readReviewedApplicationSubmitSelection,
} from "./reviewed-application-submit-material.js"

vi.mock("../runtime/selected-job-reviewed-artifact-read.js", () => ({ readSelectedJobReviewedArtifactWithClient: vi.fn() }))

const identity: ApplicationSubmitIdentity = {
  userId: "owner", sessionId: "session", jobId: "job", fillTurnId: "fill-turn", applicationTaskId: "application",
  approvalId: "approval", constraintHash: "a".repeat(64),
}
const selectedJob = {
  id: identity.jobId, company: "Synthetic company", role: "Engineer", location: null, status: "saved", score: null,
  url: "https://example.invalid/job", source: "synthetic", salary: null, description: "Synthetic description", keywords: "SQL",
}
const selectedResume = {
  id: "resume", name: "Synthetic base", kind: "base", origin: "manual", isDefault: true,
  content: { name: "Bound reviewed candidate", skills: ["TypeScript"] },
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
}
const selectedMaterial = buildAgentSelectedJobMaterial({ job: selectedJob, baseResume: selectedResume, personaFacts: [] })
const proof: SelectedJobReviewedArtifact = {
  jobId: "job", sourceTurnId: "source-turn", rootTaskId: "source-root", graphRevision: 7,
  writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "review-call", artifactId: "draft", version: 3,
  reviewHash: `sha256:${"a".repeat(64)}`, contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: selectedMaterial.preparation.sourceDigest,
  content: "Authoritative private draft.\nSecond line.",
}
const { content, ...proofIdentity } = proof
const payload = { applicationTaskId: identity.applicationTaskId, jobId: identity.jobId, resumeId: "resume", coverLetterId: null }
const legacyManifest = {
  schemaVersion: "agent-harness.application-submission.v1", ...payload, answersHash: "e".repeat(64),
}
const confirmedAnswers = { eligible: "yes" }
const task = {
  id: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId, sessionId: identity.sessionId,
  fillTurnId: identity.fillTurnId, fillTurnSessionId: identity.sessionId, fillTurnUserId: identity.userId, resumeId: "resume",
  coverLetterId: null, confirmedAnswers,
}
const filler = { id: "filler", attemptCount: 2 }
const binding = {
  schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1",
  userId: identity.userId, sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, applicationTaskId: identity.applicationTaskId,
  fillerTaskId: filler.id, attemptCount: 2, leaseOwner: "worker", leaseExpiresAt: "2099-01-02T03:04:05.001Z", ...proofIdentity,
}
const event = { actor: "worker", data: binding, createdAt: new Date("2099-01-02T03:04:00.000Z") }
const selected = { reviewedApplicationMaterialSource: { schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: proof.sourceTurnId } }
function eventFillTurnId(row: unknown): unknown {
  if (!row || typeof row !== "object" || !("data" in row) || !row.data || typeof row.data !== "object") return undefined
  return "fillTurnId" in row.data ? row.data.fillTurnId : undefined
}
function classifiableFillTurnId(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
}

async function fixture(options: {
  tasks?: unknown[]; fillers?: unknown[]; events?: unknown[]; artifact?: Record<string, unknown> | null;
  approval?: Record<string, unknown>; current?: SelectedJobReviewedArtifact | null;
  sourceJob?: typeof selectedJob & { createdAt?: string; updatedAt?: string }; sourceResume?: typeof selectedResume; taskResumeId?: string;
} = {}) {
  const taskResumeId = options.taskResumeId ?? "resume"
  const submissionPayload = { ...payload, resumeId: taskResumeId }
  const material = await bindReviewedApplicationSubmissionMaterial(submissionPayload, proofIdentity)
  const answersHash = await hashAgentReceiptValue("answers", confirmedAnswers)
  const materialHash = await hashApplicationSubmissionMaterial(material)
  const manifest = buildApplicationSubmissionManifest(material, answersHash)
  if (!materialHash || !manifest) throw new Error("Invalid reviewed test manifest")
  const hash = hashArtifactContent(manifest)
  const artifact = {
    id: "application:application", userId: identity.userId, jobId: identity.jobId, artifactType: "application", lifecycle: "base",
    content: manifest, hash, baseId: "application:application", baseHash: hash, previousHash: null, version: 1,
    constraintHash: hashArtifactContent({ applicationTaskId: identity.applicationTaskId, jobId: identity.jobId }),
    provenanceRefs: ["application-task:application"], evidenceRefs: ["application-task:application"],
    ...options.artifact,
  }
  const approval = { resourceHash: hash.slice(7), materialHash, answersHash, payload: submissionPayload, ...options.approval }
  const query = vi.fn(async (sql: string, _values?: unknown[]) => {
    let rows: unknown[]
    if (sql.includes('FROM "application_tasks"')) rows = options.tasks ?? [{ ...task, resumeId: taskResumeId }]
    else if (sql.includes('FROM "sub_agent_tasks"')) rows = options.fillers ?? [filler]
    else if (sql.includes('FROM "application_task_events"')) {
      rows = (options.events ?? [event]).filter(row => {
        const fillTurnId = eventFillTurnId(row)
        return fillTurnId === identity.fillTurnId || !classifiableFillTurnId(fillTurnId)
      }).slice(0, 2)
    }
    else if (sql.includes('FROM "agent_artifact"')) rows = options.artifact === null ? [] : [artifact]
    else if (sql.includes('FROM "Job"')) rows = [options.sourceJob ?? selectedJob]
    else if (sql.includes('FROM "Resume"')) rows = [options.sourceResume ?? selectedResume]
    else if (sql.includes('FROM persona_facts')) rows = []
    else throw new Error("Unexpected material proof query")
    return { rows, rowCount: rows.length }
  })
  const client = { query } as unknown as PoolClient
  vi.mocked(readSelectedJobReviewedArtifactWithClient).mockReset()
  vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(options.current === undefined ? proof : options.current)
  return {
    client, query, approval,
    read: (currentSource = true) => readReviewedApplicationSubmitMaterial({ client, identity, sourceTurnId: proof.sourceTurnId, approval, currentSource }),
  }
}

describe("reviewed Worker submit material proof", () => {
  it("parses only the exact Fill Turn source selector", async () => {
    let input: unknown = selected
    const query = vi.fn(async () => ({ rows: [{ input }], rowCount: 1 }))
    const client = { query } as unknown as PoolClient
    await expect(readReviewedApplicationSubmitSelection(client, identity)).resolves.toEqual({ kind: "selected", sourceTurnId: proof.sourceTurnId })
    input = {}
    await expect(readReviewedApplicationSubmitSelection(client, identity)).resolves.toEqual({ kind: "absent" })
    input = { reviewedApplicationMaterialSource: { ...selected.reviewedApplicationMaterialSource, extra: true } }
    await expect(readReviewedApplicationSubmitSelection(client, identity)).resolves.toEqual({ kind: "invalid" })
    expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3'), [identity.fillTurnId, identity.sessionId, identity.userId])
  })

  it("binds signed hashes and unique exact browser start to current owner material", async () => {
    const test = await fixture()
    expect(await test.read()).toEqual({ artifactHash: test.approval.resourceHash, reviewedCoverLetter: content })
    expect(readSelectedJobReviewedArtifactWithClient).toHaveBeenCalledExactlyOnceWith(test.client, {
      userId: identity.userId, sessionId: identity.sessionId, jobId: identity.jobId, sourceTurnId: proof.sourceTurnId,
    })
    expect(test.query.mock.calls.every(([sql]) => !/^(INSERT|UPDATE|DELETE)/.test(sql))).toBe(true)
  })

  it("returns the exact digest-bound Job and base Resume snapshot only when requested", async () => {
    const test = await fixture()
    const result = await readReviewedApplicationSubmitMaterial({
      client: test.client, identity, sourceTurnId: proof.sourceTurnId, approval: test.approval,
      currentSource: true, includeResumeSource: true,
    })
    expect(result?.resumeSource).toEqual({ job: selectedMaterial.job, baseResume: selectedMaterial.baseResume })
    expect(result?.resumeSource?.baseResume.id).toBe(task.resumeId)
    expect(result?.resumeSource?.job.keywords).toBe(selectedMaterial.job.keywords)
  })

  it("rejects same-ID Resume content drift before returning a PDF source snapshot", async () => {
    const driftedResume = { ...selectedResume, content: { name: "Changed candidate", skills: ["Rust"] } }
    const test = await fixture({ sourceResume: driftedResume })
    await expect(readReviewedApplicationSubmitMaterial({
      client: test.client, identity, sourceTurnId: proof.sourceTurnId, approval: test.approval,
      currentSource: true, includeResumeSource: true,
    })).resolves.toBeNull()
  })

  it("rejects when the approved task Resume ID differs from the immutable selected source", async () => {
    const test = await fixture({ taskResumeId: "other-resume" })
    await expect(readReviewedApplicationSubmitMaterial({
      client: test.client, identity, sourceTurnId: proof.sourceTurnId, approval: test.approval,
      currentSource: true, includeResumeSource: true,
    })).resolves.toBeNull()
  })

  it("keeps the original firing attempt when the completed filler was recovered after issuance", async () => {
    const test = await fixture({ fillers: [{ ...filler, attemptCount: 3 }] })
    await expect(test.read()).resolves.toMatchObject({ reviewedCoverLetter: content })
  })

  it("returns only the committed artifact hash for read-only replay without reading today's source", async () => {
    const test = await fixture({ current: null })
    expect(await test.read(false)).toEqual({ artifactHash: test.approval.resourceHash })
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
  })

  it.each([
    { tasks: [{ ...task, fillTurnUserId: "different-owner" }] }, { tasks: [{ ...task, confirmedAnswers: { eligible: "no" } }] },
    { fillers: [] }, { fillers: [filler, filler] }, { fillers: [{ ...filler, attemptCount: 1 }] }, { events: [] }, { events: [event, event] },
    { events: [{ ...event, actor: "user" }] }, { events: [{ ...event, data: { ...binding, fillerTaskId: "other-filler" } }] },
    { events: [{ ...event, data: { ...binding, sourceTurnId: "other-source" } }] }, { events: [{ ...event, data: { ...binding, coverLetter: content } }] },
    { events: [{ ...event, createdAt: new Date(binding.leaseExpiresAt) }] }, { artifact: { baseHash: "sha256:stale" } },
    { artifact: { evidenceRefs: ["application-task:other"] } }, { artifact: { content: { schemaVersion: "agent-harness.application-submission.v1" } } },
    { approval: { payload: { ...payload, reviewedCoverLetterHash: "d".repeat(64) } } }, { approval: { payload: { ...payload, resumeId: "other-resume" } } },
    { approval: { answersHash: "d".repeat(64) } }, { approval: { materialHash: "d".repeat(64) } }, { approval: { resourceHash: "d".repeat(64) } },
  ])("fails closed on each mismatched persisted identity or approved hash %#", async options => {
    const test = await fixture(options)
    expect(await test.read()).toBeNull()
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
  })

  it.each([null, { ...proof, sourceDigest: `sha256:${"e".repeat(64)}` }])("rejects missing or changed current source %#", async current => {
    const test = await fixture({ current })
    await expect(test.read()).resolves.toBeNull()
  })

  it("detects reviewed evidence even when the exact Turn selector disappears", async () => {
    const eventEvidence = await fixture({ artifact: null })
    await expect(hasReviewedSubmissionEvidence(eventEvidence.client, identity)).resolves.toBe(true)
    const artifactEvidence = await fixture({ events: [] })
    await expect(hasReviewedSubmissionEvidence(artifactEvidence.client, identity)).resolves.toBe(true)
    const legacy = await fixture({ events: [], artifact: { content: legacyManifest } })
    await expect(hasReviewedSubmissionEvidence(legacy.client, identity)).resolves.toBe(false)
  })

  it.each([
    { label: "missing", missing: true }, { label: "null", fillTurnId: null }, { label: "number", fillTurnId: 7 },
    { label: "object", fillTurnId: {} }, { label: "empty", fillTurnId: "" },
    { label: "overlong", fillTurnId: "x".repeat(257) }, { label: "padded", fillTurnId: " previous-fill-turn " },
  ])("keeps same-task malformed browser-start ID ($label) as blocking evidence", async testCase => {
    let data: unknown
    if (testCase.missing) {
      const { fillTurnId: omitted, ...withoutFillTurnId } = binding
      void omitted
      data = withoutFillTurnId
    } else data = { ...binding, fillTurnId: testCase.fillTurnId }
    const malformedEvent = { ...event, data }
    const evidence = await fixture({ events: [malformedEvent], artifact: null })
    await expect(hasReviewedSubmissionEvidence(evidence.client, identity)).resolves.toBe(true)
    const eventQuery = evidence.query.mock.calls.find(([sql]) => sql.includes('FROM "application_task_events"'))?.[0]
    expect(eventQuery).toContain("jsonb_typeof(\"data\"->'fillTurnId') IS DISTINCT FROM 'string'")
    expect(eventQuery).toContain("length(\"data\"->>'fillTurnId') NOT BETWEEN 1 AND 256")

    const selectedSource = await fixture({ events: [malformedEvent] })
    await expect(selectedSource.read()).resolves.toBeNull()
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
  })

  it("ignores a well-formed same-task historical Fill Turn while binding the current event", async () => {
    const historical = { ...event, data: { ...binding, fillTurnId: "previous-fill-turn" } }
    const current = await fixture({ events: [historical, event] })
    await expect(current.read()).resolves.toEqual({ artifactHash: current.approval.resourceHash, reviewedCoverLetter: content })

    const onlyHistory = await fixture({ events: [historical], artifact: null })
    await expect(hasReviewedSubmissionEvidence(onlyHistory.client, identity)).resolves.toBe(false)
  })

  it("exports a client-bound artifact classifier for downstream exact-source fences", async () => {
    const reviewed = await fixture()
    await expect(hasReviewedSubmissionArtifact(reviewed.client, identity)).resolves.toBe(true)
    const legacy = await fixture({ artifact: { content: legacyManifest } })
    await expect(hasReviewedSubmissionArtifact(legacy.client, identity)).resolves.toBe(false)
    const malformed = await fixture({ artifact: { content: { schemaVersion: "agent-harness.application-submission.v9" } } })
    await expect(hasReviewedSubmissionArtifact(malformed.client, identity)).resolves.toBe(true)
  })
})

describe("private completed Fill submission binding", () => {
  const scope = { ...identity, turnId: identity.fillTurnId, workerTaskId: "worker", executionId: "execution" }

  it("binds a frozen snapshot of the exact attempt without serializing its identity", () => {
    const input = { ...scope }
    const token = createCompletedFillSubmitReservationBinding(input)
    input.workerTaskId = "rotated-worker"
    input.executionId = "other-execution"
    expect(Object.isFrozen(token)).toBe(true)
    expect(JSON.stringify(token)).toBe("{}")
    expect(readCompletedFillSubmitReservationScope(token, identity)).toEqual(scope)
    expect(Object.isFrozen(readCompletedFillSubmitReservationScope(token, identity))).toBe(true)
    for (const impostor of [{ ...token }, JSON.parse(JSON.stringify(token)), Object.create(token), null]) {
      expect(readCompletedFillSubmitReservationScope(impostor as CompletedFillSubmitReservationBinding, identity)).toBeNull()
    }
  })

  it.each(Object.keys(identity) as Array<keyof ApplicationSubmitIdentity>)("rejects a different %s", key => {
    const token = createCompletedFillSubmitReservationBinding(scope)
    expect(readCompletedFillSubmitReservationScope(token, { ...identity, [key]: "different" })).toBeNull()
  })

  it.each([
    { turnId: "other-turn" }, { workerTaskId: "" }, { executionId: "wrong\u0000execution" },
    { approvalId: " approval" }, { constraintHash: "a".repeat(64) + "\n" },
  ])("rejects an incomplete or malformed server scope %#", overrides => {
    expect(() => createCompletedFillSubmitReservationBinding({ ...scope, ...overrides }))
      .toThrow(expect.objectContaining({ code: "submission_scope_mismatch" }))
  })
})
