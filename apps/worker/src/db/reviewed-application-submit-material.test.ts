import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import {
  bindReviewedApplicationSubmissionMaterial,
  buildApplicationSubmissionManifest,
  hashAgentReceiptValue,
  hashApplicationSubmissionMaterial,
} from "@jobcopilot/shared"
import type { ApplicationSubmitIdentity } from "../queue/application-submit-fence.js"
import { readSelectedJobReviewedArtifactWithClient, type SelectedJobReviewedArtifact } from "../runtime/selected-job-reviewed-artifact-read.js"
import { hashArtifactContent } from "../runtime/subagents/artifact-adapters.js"
import {
  createCompletedFillSubmitReservationBinding, hasReviewedSubmissionEvidence, readCompletedFillSubmitReservationScope,
  readReviewedApplicationSubmitMaterial, type CompletedFillSubmitReservationBinding,
} from "./reviewed-application-submit-material.js"

vi.mock("../runtime/selected-job-reviewed-artifact-read.js", () => ({ readSelectedJobReviewedArtifactWithClient: vi.fn() }))

const identity: ApplicationSubmitIdentity = {
  userId: "owner", sessionId: "session", jobId: "job", fillTurnId: "fill-turn", applicationTaskId: "application",
  approvalId: "approval", constraintHash: "a".repeat(64),
}
const proof: SelectedJobReviewedArtifact = {
  jobId: "job", sourceTurnId: "source-turn", rootTaskId: "source-root", graphRevision: 7,
  writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "review-call", artifactId: "draft", version: 3,
  reviewHash: `sha256:${"a".repeat(64)}`, contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: `sha256:${"c".repeat(64)}`,
  content: "Authoritative private draft.\nSecond line.",
}
const { content, ...proofIdentity } = proof
const payload = { applicationTaskId: identity.applicationTaskId, jobId: identity.jobId, resumeId: "resume", coverLetterId: null }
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

async function fixture(options: {
  tasks?: unknown[]; fillers?: unknown[]; events?: unknown[]; artifact?: Record<string, unknown> | null;
  approval?: Record<string, unknown>; current?: SelectedJobReviewedArtifact | null;
} = {}) {
  const material = await bindReviewedApplicationSubmissionMaterial(payload, proofIdentity)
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
  const approval = { resourceHash: hash.slice(7), materialHash, answersHash, payload, ...options.approval }
  const query = vi.fn(async (sql: string, _values?: unknown[]) => {
    let rows: unknown[]
    if (sql.includes('FROM "application_tasks"')) rows = options.tasks ?? [task]
    else if (sql.includes('FROM "sub_agent_tasks"')) rows = options.fillers ?? [filler]
    else if (sql.includes('FROM "application_task_events"')) rows = options.events ?? [event]
    else if (sql.includes('FROM "agent_artifact"')) rows = options.artifact === null ? [] : [artifact]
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
  it("binds the signed hashes and unique exact browser start to current owner material", async () => {
    const test = await fixture()
    expect(await test.read()).toEqual({ artifactHash: test.approval.resourceHash, reviewedCoverLetter: content })
    expect(readSelectedJobReviewedArtifactWithClient).toHaveBeenCalledExactlyOnceWith(test.client, {
      userId: identity.userId, sessionId: identity.sessionId, jobId: identity.jobId, sourceTurnId: proof.sourceTurnId,
    })
    expect(test.query.mock.calls.every(([sql]) => !/^(INSERT|UPDATE|DELETE)/.test(sql))).toBe(true)
  })

  it("keeps the original firing attempt when the same completed filler recovered after issuance", async () => {
    const test = await fixture({ fillers: [{ ...filler, attemptCount: 3 }] })
    await expect(test.read()).resolves.toMatchObject({ reviewedCoverLetter: content })
  })

  it("returns an earlier committed proof for read-only replay without reading today's source or returning raw material", async () => {
    const test = await fixture({ current: null })
    expect(await test.read(false)).toEqual({ artifactHash: test.approval.resourceHash })
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
  })

  it.each([
    { tasks: [{ ...task, fillTurnUserId: "different-owner" }] },
    { tasks: [{ ...task, confirmedAnswers: { eligible: "no" } }] },
    { fillers: [] },
    { fillers: [filler, filler] },
    { fillers: [{ ...filler, attemptCount: 1 }] },
    { events: [] },
    { events: [event, event] },
    { events: [{ ...event, actor: "user" }] },
    { events: [{ ...event, data: { ...binding, fillerTaskId: "other-filler" } }] },
    { events: [{ ...event, data: { ...binding, sourceTurnId: "other-source" } }] },
    { events: [{ ...event, data: { ...binding, coverLetter: content } }] },
    { events: [{ ...event, createdAt: new Date(binding.leaseExpiresAt) }] },
    { artifact: { baseHash: "sha256:stale" } },
    { artifact: { evidenceRefs: ["application-task:other"] } },
    { artifact: { content: { schemaVersion: "agent-harness.application-submission.v1" } } },
    { approval: { payload: { ...payload, reviewedCoverLetterHash: "d".repeat(64) } } },
    { approval: { payload: { ...payload, resumeId: "other-resume" } } },
    { approval: { answersHash: "d".repeat(64) } },
    { approval: { materialHash: "d".repeat(64) } },
    { approval: { resourceHash: "d".repeat(64) } },
  ])("closes every mismatched persisted identity or approved hash %#", async options => {
    const test = await fixture(options)
    expect(await test.read()).toBeNull()
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
  })

  it.each([null, { ...proof, sourceDigest: `sha256:${"e".repeat(64)}` }])(
    "rejects a missing or changed current source commitment %# while leaving replay read-only",
    async current => {
      const test = await fixture({ current })
      await expect(test.read()).resolves.toBeNull()
    },
  )

  it("detects reviewed evidence even if the exact Turn marker has disappeared", async () => {
    const savedEvent = await fixture({ artifact: null })
    await expect(hasReviewedSubmissionEvidence(savedEvent.client, identity)).resolves.toBe(true)
    const savedArtifact = await fixture({ events: [] })
    await expect(hasReviewedSubmissionEvidence(savedArtifact.client, identity)).resolves.toBe(true)
    const legacy = await fixture({ events: [], artifact: { content: { schemaVersion: "agent-harness.application-submission.v1" } } })
    await expect(hasReviewedSubmissionEvidence(legacy.client, identity)).resolves.toBe(false)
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
