import { describe, expect, it, vi } from "vitest"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import { bindReviewedApplicationSubmissionMaterial, buildAgentSelectedJobMaterial, buildApplicationSubmissionManifest, hashAgentReceiptValue, hashApplicationSubmissionMaterial } from "@jobcopilot/shared"
import type { Pool } from "pg"

import { createApplicationSubmitRepository, type ReviewedReservationOptions, type SubmissionAttempt } from "./application-submit-repo.js"
import { createCompletedFillSubmitReservationBinding } from "./reviewed-application-submit-material.js"
import * as preArm from "./reviewed-application-submit-pre-arm.js"
import * as turnState from "./reviewed-application-submit-turn-state.js"
import type { ApplicationSubmitIdentity } from "../queue/application-submit-fence.js"
import { protocolScope, type ApprovalScopeInput } from "../runtime/approval/types.js"
import { readSelectedJobReviewedArtifactWithClient, type SelectedJobReviewedArtifact } from "../runtime/selected-job-reviewed-artifact-read.js"
import { hashArtifactContent } from "../runtime/subagents/artifact-adapters.js"

vi.mock("../runtime/selected-job-reviewed-artifact-read.js", () => ({ readSelectedJobReviewedArtifactWithClient: vi.fn() }))

const identity: ApplicationSubmitIdentity = { sessionId: "session-a", fillTurnId: "turn-a", applicationTaskId: "application-a", userId: "user-a", jobId: "job-a", approvalId: "receipt-a", constraintHash: "c".repeat(64) }
const savedAttempt: SubmissionAttempt = { id: "attempt-a", userId: identity.userId, jobId: identity.jobId, receiptId: identity.approvalId, constraintHash: identity.constraintHash, artifactHash: "a".repeat(64), state: "reserved", responseRef: null, errorCode: null, createdAt: new Date(), updatedAt: new Date() }

function fixture(options: { fillTurnId?: string; attempt?: SubmissionAttempt | null; turnInput?: unknown } = {}) {
  const calls: Array<{ sql: string; values?: unknown[] }> = []
  const audit: unknown[][] = []
  let attempt = options.attempt ?? null
  const client = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values })
      if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: identity.sessionId }], rowCount: 1 }
      if (sql.startsWith('SELECT "input" FROM "agent_turns"')) return { rows: [{ input: options.turnInput }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns"')) return { rows: [{ id: identity.fillTurnId }], rowCount: 1 }
      if (sql.includes('FROM "sub_agent_tasks"')) return { rows: [{ id: "filler-a" }], rowCount: 1 }
      if (sql.includes('INSERT INTO "application_task_events"')) { audit.push(values ?? []); return { rows: [], rowCount: 1 } }
      if (sql.includes('FROM "application_tasks"')) return { rows: [{ sessionId: identity.sessionId, fillTurnId: options.fillTurnId ?? identity.fillTurnId, fillTurnSessionId: options.fillTurnId === undefined ? identity.sessionId : "session-a", fillTurnUserId: identity.userId }], rowCount: 1 }
      if (sql.includes('FROM "Job"')) return { rows: [{ id: identity.jobId }], rowCount: 1 }
      if (sql === "SELECT set_config($1, $2, true)" || ["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [], rowCount: 1 }
      if (sql.includes('FROM "submission_attempt"')) return { rows: attempt ? [attempt] : [], rowCount: attempt ? 1 : 0 }
      if (sql.includes('INSERT INTO "submission_attempt"')) {
        attempt = { ...savedAttempt, id: String(values?.[0]), artifactHash: String(values?.[5]) }
        return { rows: [attempt], rowCount: 1 }
      }
      if (sql.includes('UPDATE "submission_attempt"')) {
        if (!attempt || attempt.state !== "reserved") return { rows: [], rowCount: 0 }
        attempt = sql.includes("'submitted'") ? { ...attempt, state: "submitted", responseRef: String(values?.[0]) } : { ...attempt, state: "failed", errorCode: String(values?.[0]) }
        return { rows: [attempt], rowCount: 1 }
      }
      return { rows: [], rowCount: 1 }
    }), release: vi.fn(),
  }
  const pool = { connect: vi.fn(async () => client), query: vi.fn(async () => ({ rows: [{ id: identity.jobId, userId: identity.userId, company: "Acme", role: "Engineer", url: "https://jobs.example/apply", source: "greenhouse" }], rowCount: 1 })) }
  return { repository: createApplicationSubmitRepository(pool as never), pool, client, calls, audit, getAttempt: () => attempt }
}

describe("application submit pg repository", () => {
  it("looks up a target with tenant and server-owned URL predicates", async () => {
    const test = fixture()
    await expect(test.repository.findTarget(identity.userId, identity.jobId)).resolves.toMatchObject({ jobId: identity.jobId, applyUrl: "https://jobs.example/apply" })
    expect(test.pool.query).toHaveBeenCalledWith(expect.stringContaining('"userId" = $2 AND "url" IS NOT NULL'), [identity.jobId, identity.userId])
  })

  it("locks session, Turn, filler, application task, and Job before consuming the exact approval and reserving", async () => {
    const test = fixture()
    const authorize = vi.fn(async () => ({ kind: "authorized" as const, artifactHash: savedAttempt.artifactHash }))
    await expect(test.repository.reserveAndConsume(identity, authorize)).resolves.toMatchObject({ kind: "reserved", attempt: { receiptId: identity.approvalId } })
    const locks = test.calls.filter(call => call.sql.includes("FOR UPDATE")).map(call => call.sql)
    expect(locks.findIndex(sql => sql.includes('FROM "agent_sessions"'))).toBeLessThan(locks.findIndex(sql => sql.includes('FROM "agent_turns"')))
    expect(locks.findIndex(sql => sql.includes('FROM "agent_turns"'))).toBeLessThan(locks.findIndex(sql => sql.includes('FROM "sub_agent_tasks"')))
    expect(locks.findIndex(sql => sql.includes('FROM "sub_agent_tasks"'))).toBeLessThan(locks.findIndex(sql => sql.includes('FROM "application_tasks"')))
    expect(locks.findIndex(sql => sql.includes('FROM "application_tasks"'))).toBeLessThan(locks.findIndex(sql => sql.includes('FROM "Job"')))
    expect(authorize).toHaveBeenCalledOnce()
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "submission_attempt"'))).toBe(true)
    expect(test.calls.map(call => call.sql)).toContain("COMMIT")
  })

  it("replays a matching receipt only after inspecting its approval in the same fenced transaction", async () => {
    const existing = { ...savedAttempt, state: "submitted" as const, responseRef: "confirmation-1" }
    const test = fixture({ attempt: existing })
    const authorize = vi.fn(async () => ({ kind: "authorized" as const, artifactHash: existing.artifactHash }))
    await expect(test.repository.reserveAndConsume(identity, authorize)).resolves.toMatchObject({ kind: "replay", attempt: existing })
    expect(authorize).toHaveBeenCalledWith(test.client, "replay")
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "submission_attempt"'))).toBe(false)
  })

  it("makes the old claim audit-only once a successor fill Turn is bound", async () => {
    const test = fixture({ fillTurnId: "successor-turn" })
    const authorize = vi.fn()
    await expect(test.repository.reserveAndConsume(identity, authorize)).resolves.toEqual({ kind: "fenced" })
    expect(authorize).not.toHaveBeenCalled()
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "submission_attempt"'))).toBe(false)
    expect(test.audit).toHaveLength(1)
    expect(test.calls.map(call => call.sql)).toContain("COMMIT")
  })

  it("does not persist late success or failure callbacks after the successor binding", async () => {
    const test = fixture({ fillTurnId: "successor-turn", attempt: savedAttempt })
    await expect(test.repository.markSubmitted(identity, "late-confirmation")).resolves.toEqual({ kind: "fenced" })
    await expect(test.repository.markFailed(identity, "late-failure")).resolves.toEqual({ kind: "fenced" })
    expect(test.getAttempt()).toMatchObject({ state: "reserved", responseRef: null, errorCode: null })
    expect(test.audit).toHaveLength(2)
    expect(test.calls.some(call => call.sql.includes('UPDATE "submission_attempt"'))).toBe(false)
  })

  it("updates only the currently bound exact approval attempt", async () => {
    const test = fixture({ attempt: savedAttempt })
    await expect(test.repository.markSubmitted(identity, "confirmation-1")).resolves.toMatchObject({ kind: "updated", attempt: { state: "submitted", responseRef: "confirmation-1" } })
    const update = test.calls.find(call => call.sql.includes('UPDATE "submission_attempt"'))
    expect(update?.sql).toContain('"userId" = $2 AND "jobId" = $3 AND "receiptId" = $4 AND "constraintHash" = $5')
    expect(update?.values).toEqual(["confirmation-1", identity.userId, identity.jobId, identity.approvalId, identity.constraintHash])
  })
})

const selectedJob = {
  id: identity.jobId, company: "Synthetic company", role: "Engineer", location: null, status: "saved", score: null,
  url: "https://example.invalid/job", source: "synthetic", salary: null, description: "Synthetic description", keywords: "SQL",
}
const selectedResume = {
  id: "resume-a", name: "Synthetic base", kind: "base", origin: "manual", isDefault: true,
  content: { text: "Synthetic owner resume" }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
}
const selectedPersonaFact = {
  id: "fact-a", key: "language", category: "language", value: "English C1", source: "resume", sourceRef: "resume:language",
  confidence: 0.98, allowedUses: ["cover_letter"],
}
const selectedMaterial = buildAgentSelectedJobMaterial({ job: selectedJob, baseResume: selectedResume, personaFacts: [selectedPersonaFact] })
const source: SelectedJobReviewedArtifact = {
  sourceTurnId: "source-a", rootTaskId: "source-root", graphRevision: 7, jobId: identity.jobId,
  writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "review-call", version: 3, artifactId: "draft",
  reviewHash: `sha256:${"a".repeat(64)}`, contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: selectedMaterial.preparation.sourceDigest,
  content: "Authoritative private draft.\nSecond line.",
}
const { content: privateContent, ...proof } = source
const reviewedTurn = { reviewedApplicationMaterialSource: {
  schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: source.sourceTurnId,
} }
const support = { reviewedSubmissionReady: true } as const

async function reviewedFixture(options: {
  hint?: unknown; lockedInput?: unknown; stopped?: boolean; expire?: boolean; staleAnswers?: boolean;
  invalidTool?: boolean; failedReservation?: boolean; goalChanged?: boolean; inactive?: boolean; current?: SelectedJobReviewedArtifact | null;
} = {}) {
  const values = { applicationTaskId: identity.applicationTaskId, jobId: identity.jobId, resumeId: "resume-a", coverLetterId: null }
  const task = {
    id: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId, sessionId: identity.sessionId,
    fillTurnId: identity.fillTurnId, fillTurnSessionId: identity.sessionId, fillTurnUserId: identity.userId, resumeId: "resume-a",
    coverLetterId: null, confirmedAnswers: options.staleAnswers ? { eligible: "no" } : { eligible: "yes" },
  }
  const material = await bindReviewedApplicationSubmissionMaterial(values, proof)
  const answersHash = await hashAgentReceiptValue("answers", { eligible: "yes" })
  const materialHash = await hashApplicationSubmissionMaterial(material)
  const manifest = buildApplicationSubmissionManifest(material, answersHash)
  if (!materialHash || !manifest) throw new Error("Invalid reviewed test manifest")
  const hash = hashArtifactContent(manifest)
  const scope: ApprovalScopeInput = {
    userId: identity.userId, sessionId: identity.sessionId, turnId: identity.fillTurnId, jobId: identity.jobId,
    toolCallId: options.invalidTool ? "another-tool-call" : `application-submit:${identity.applicationTaskId}`,
    action: "submit_application", resourceHash: hash.slice(7), materialHash, answersHash, revision: 3,
    expiresAt: new Date(options.expire ? "2000-01-01T00:00:00.000Z" : "2099-01-02T03:04:05.001Z"),
  }
  const nonceHash = "d".repeat(64)
  const reviewedIdentity = { ...identity, constraintHash: await hashApprovalScope(protocolScope(scope, nonceHash)) }
  let approval = {
    ...scope, id: identity.approvalId, taskId: identity.applicationTaskId, type: "submit_application", status: "approved",
    scopeHash: reviewedIdentity.constraintHash, nonceHash, payload: values, title: "Submit", body: "Review before submission",
    createdAt: new Date("2000-01-01T00:00:01.000Z"), decidedAt: new Date("2000-01-01T00:00:02.000Z"), consumedAt: null as Date | null,
  }
  let attempt: SubmissionAttempt | null = null
  let snapshot: { approval: typeof approval; attempt: SubmissionAttempt | null } = { approval, attempt }
  let markerReads = 0
  const artifact = {
    id: `application:${task.id}`, userId: task.userId, jobId: task.jobId, artifactType: "application", lifecycle: "base",
    content: manifest, hash, baseId: `application:${task.id}`, baseHash: hash, previousHash: null, version: 1,
    constraintHash: hashArtifactContent({ applicationTaskId: task.id, jobId: task.jobId }),
    provenanceRefs: [`application-task:${task.id}`], evidenceRefs: [`application-task:${task.id}`],
  }
  const browserEvent = { actor: "worker", createdAt: new Date("2000-01-02T00:01:00.000Z"), data: {
    schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1",
    userId: task.userId, sessionId: task.sessionId, fillTurnId: task.fillTurnId, applicationTaskId: task.id,
    fillerTaskId: "filler-a", attemptCount: 2, leaseOwner: "worker-a", leaseExpiresAt: "2000-01-02T00:02:00.000Z", ...proof,
  } }
  const calls: Array<{ sql: string; args: unknown[] }> = []
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    calls.push({ sql, args })
    const result = (rows: unknown[]) => ({ rows, rowCount: rows.length })
    if (sql === "BEGIN") { snapshot = { approval, attempt }; markerReads = 0 }
    if (sql === "ROLLBACK") { approval = snapshot.approval; attempt = snapshot.attempt }
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { ...result([]), command: sql }
    if (sql.includes("set_config")) return result([])
    if (sql.includes("pg_current_xact_id")) return result([{ transaction_id: "77" }])
    if (sql.startsWith('SELECT "input" FROM "agent_turns"')) {
      const input = markerReads++ === 0
        ? Object.hasOwn(options, "hint") ? options.hint : reviewedTurn
        : Object.hasOwn(options, "lockedInput") ? options.lockedInput : reviewedTurn
      return result([{ input }])
    }
    if (sql.includes('AS "sessionStatus"')) {
      if (options.inactive && sql.includes("app.checkpoint = 'browser_active'")) return result([])
      return result([{ sessionStatus: "running", turnStatus: "waiting_for_approval", stopped: !!options.stopped }])
    }
    if (sql.includes('FROM "agent_approvals"')) return result([approval])
    if (sql.includes('UPDATE "agent_approvals"')) {
      if (approval.status !== "approved") return result([])
      approval = { ...approval, status: "consumed", consumedAt: args[0] as Date }
      return result([approval])
    }
    if (sql.includes('AS "hasRequest"')) return result([{ hasRequest: true, hasGoalRevision: !!options.goalChanged }])
    if (sql.includes('UPDATE "agent_sessions"')) return result([{ eventSequence: "10" }])
    if (sql.includes('FROM "agent_sessions"')) return result([{ id: task.sessionId }])
    if (sql.includes('FROM "agent_turns"')) return result([{ id: task.fillTurnId }])
    if (sql.includes('FROM "sub_agent_tasks"')) return result([{ id: "filler-a", attemptCount: 2 }])
    if (sql.includes('FROM "application_tasks"')) return result([task])
    if (sql.includes('FROM "Job"') && sql.includes('WHERE "id" = $1 AND "userId" = $2')) {
      return result(args[0] === identity.jobId && args[1] === identity.userId
        ? [{ ...selectedJob, createdAt: new Date(selectedResume.createdAt), updatedAt: new Date(selectedResume.updatedAt) }] : [])
    }
    if (sql.includes('FROM "Job"')) return result([{ id: task.jobId }])
    if (sql.includes('FROM "Resume"')) return result(args[0] === identity.userId && args[1] === null
      ? [{ ...selectedResume, createdAt: new Date(selectedResume.createdAt), updatedAt: new Date(selectedResume.updatedAt) }] : [])
    if (sql.includes('FROM persona_facts')) return result(args[0] === identity.userId && args[1] === null && args[2] === "cover_letter"
      ? [{ ...selectedPersonaFact, confidence: "0.98" }] : [])
    if (sql.includes('FROM "application_task_events"')) return result([browserEvent])
    if (sql.includes('FROM "agent_artifact"')) return result([artifact])
    if (sql.includes('FROM "submission_attempt"')) return result(attempt ? [attempt] : [])
    if (sql.startsWith('INSERT INTO "submission_attempt"')) {
      if (options.failedReservation) throw { code: "23505" }
      attempt = { ...savedAttempt, id: String(args[0]), constraintHash: String(args[4]), artifactHash: String(args[5]) }
      return result([attempt])
    }
    if (sql.startsWith('UPDATE "submission_attempt"') && attempt?.state === "reserved") {
      attempt = { ...attempt, state: "submitted", responseRef: String(args[0]) }
      return result([attempt])
    }
    if (sql.startsWith("INSERT")) return result([])
    throw new Error("Unexpected reviewed reservation query: " + sql)
  })
  const client = { query, release: vi.fn() }
  const pool = { connect: vi.fn(async () => client) } as unknown as Pool
  const repository = createApplicationSubmitRepository(pool)
  const legacyAuthorize = vi.fn(async () => ({ kind: "authorized" as const, artifactHash: "e".repeat(64) }))
  vi.mocked(readSelectedJobReviewedArtifactWithClient).mockReset()
  vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(options.current === undefined ? source : options.current)
  return {
    calls, client, legacyAuthorize, nowApproval: () => approval, attempt: () => attempt,
    reserve: (reviewed?: ReviewedReservationOptions) => repository.reserveAndConsume(reviewedIdentity, legacyAuthorize, reviewed),
    reserveLegacy: () => repository.reserveAndConsume(reviewedIdentity, legacyAuthorize),
    finish: () => repository.markSubmitted(reviewedIdentity, "synthetic-confirmation"),
    reviewedIdentity,
  }
}

describe("reviewed Worker reservation", () => {
  it("takes the source fence before ordered locks, then consumes once and returns only private transient content", async () => {
    const test = await reviewedFixture()
    await expect(test.reserve(support)).resolves.toMatchObject({
      kind: "reserved", reviewedCoverLetter: privateContent, attempt: { receiptId: identity.approvalId },
    })
    expect(test.legacyAuthorize).not.toHaveBeenCalled()
    const index = (fragment: string) => test.calls.findIndex(call => call.sql.includes(fragment))
    const boundaries = [index('SELECT "input" FROM "agent_turns"'), index("pg_advisory_xact_lock"),
      index('FROM "agent_sessions"'), index('SELECT "id" FROM "agent_turns"'), index('FROM "sub_agent_tasks"'),
      index('FROM "application_tasks"'), index('FROM "Job"'), index('FROM "agent_approvals"'),
      index('FROM "agent_artifact"'), index('UPDATE "agent_approvals"'), index('INSERT INTO "submission_attempt"'), index("COMMIT")]
    expect(boundaries.every(position => position >= 0)).toBe(true)
    expect(boundaries).toEqual([...boundaries].sort((a, b) => a - b))
    expect(test.nowApproval().status).toBe("consumed")
    expect(test.calls.filter(call => call.sql.startsWith('UPDATE "agent_approvals"'))).toHaveLength(1)
    expect(test.calls.filter(call => call.sql.startsWith('INSERT INTO "submission_attempt"'))).toHaveLength(1)
    expect(JSON.stringify(test.calls)).not.toContain(privateContent)
    expect(readSelectedJobReviewedArtifactWithClient).toHaveBeenCalledExactlyOnceWith(test.client, {
      userId: identity.userId, sessionId: identity.sessionId, jobId: identity.jobId, sourceTurnId: source.sourceTurnId,
    })
  })

  it("does not consume or reserve reviewed material when the caller has no protected adapter", async () => {
    const test = await reviewedFixture()
    await expect(test.reserveLegacy()).resolves.toEqual({ kind: "fenced" })
    expect(test.legacyAuthorize).not.toHaveBeenCalled()
    expect(test.nowApproval().status).toBe("approved")
    expect(test.attempt()).toBeNull()
    expect(test.calls.some(call => call.sql.includes('FROM "agent_approvals"'))).toBe(false)
    expect(test.calls.some(call => call.sql.startsWith('INSERT INTO "submission_attempt"'))).toBe(false)
  })

  it.each([
    { hint: {} }, { hint: {}, lockedInput: {} }, { lockedInput: { reviewedApplicationMaterialSource: null } },
    { staleAnswers: true }, { invalidTool: true }, { stopped: true }, { inactive: true },
  ])("fails closed for changed selector, scope, material, or stopped occurrence %#", async options => {
    const test = await reviewedFixture(options)
    await expect(test.reserve(support)).resolves.toEqual({ kind: "fenced" })
    expect(test.nowApproval().status).toBe("approved")
    expect(test.attempt()).toBeNull()
    expect(test.calls.some(call => /^(UPDATE "agent_approvals"|INSERT INTO "submission_attempt")/.test(call.sql))).toBe(false)
  })

  it("prevents marker removal from downgrading a reviewed manifest into the legacy authorizer", async () => {
    const test = await reviewedFixture({ hint: null, lockedInput: null })
    await expect(test.reserve(support)).resolves.toEqual({ kind: "fenced" })
    expect(test.legacyAuthorize).not.toHaveBeenCalled()
    expect(test.nowApproval().status).toBe("approved")
    expect(test.attempt()).toBeNull()
  })

  it("refuses stale current source before receipt consumption or attempt insertion", async () => {
    const test = await reviewedFixture({ current: null })
    await expect(test.reserve(support)).resolves.toEqual({ kind: "fenced" })
    expect(test.nowApproval().status).toBe("approved")
    expect(test.attempt()).toBeNull()
    expect(test.calls.some(call => /^(UPDATE "agent_approvals"|INSERT INTO "submission_attempt")/.test(call.sql))).toBe(false)
  })

  it("replays a consumed reviewed receipt read-only without today's source or private material", async () => {
    const test = await reviewedFixture()
    await expect(test.reserve(support)).resolves.toMatchObject({ kind: "reserved" })
    const index = test.calls.length
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockReset().mockResolvedValue(null)
    const replay = await test.reserveLegacy()
    expect(replay).toEqual({ kind: "replay", attempt: test.attempt(), artifactHash: test.nowApproval().resourceHash })
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
    expect(test.calls.slice(index).some(call => /^(UPDATE|INSERT|DELETE)/.test(call.sql))).toBe(false)
  })
})


describe("completed Fill reservation admission", () => {
  it("discards the private transaction client when rollback cannot be confirmed", async () => {
    const test = await reviewedFixture()
    const scope = { ...test.reviewedIdentity, turnId: identity.fillTurnId, workerTaskId: "worker", executionId: "execution" }
    const proof = vi.spyOn(preArm, "readCompletedFillReservationAuthorityWithClient").mockRejectedValue(new Error("proof_failed"))
    const query = test.client.query.getMockImplementation()!
    test.client.query.mockImplementation(async (sql, args) => {
      if (sql === "ROLLBACK") throw new Error("rollback_ack_lost")
      return query(sql, args)
    })
    try {
      await expect(test.reserve({ ...support, completedFillBinding: createCompletedFillSubmitReservationBinding(scope) })).rejects.toThrow("proof_failed")
      expect(test.client.release).toHaveBeenCalledWith(true)
      expect(test.legacyAuthorize).not.toHaveBeenCalled()
    } finally { proof.mockRestore() }
  })

  it.each(["rollback", "unknown"])("does not return a reservation on %s commit and discards the client", async outcome => {
    const test = await reviewedFixture()
    const scope = { ...test.reviewedIdentity, turnId: identity.fillTurnId, workerTaskId: "worker", executionId: "execution" }
    const proof = vi.spyOn(preArm, "readCompletedFillReservationAuthorityWithClient").mockResolvedValue({
      approval: { status: "approved", consumedAt: null, scopeHash: test.reviewedIdentity.constraintHash,
        scope: { toolCallId: `application-submit:${identity.applicationTaskId}`, resourceHash: test.nowApproval().resourceHash } },
      material: { artifactHash: test.nowApproval().resourceHash, reviewedCoverLetter: privateContent },
    } as Awaited<ReturnType<typeof preArm.readCompletedFillReservationAuthorityWithClient>>)
    const query = test.client.query.getMockImplementation()!
    test.client.query.mockImplementation(async (sql, args) => {
      if (sql === "COMMIT") {
        if (outcome === "unknown") throw new Error("commit_ack_lost")
        return { rows: [], rowCount: 0, command: "ROLLBACK" }
      }
      return query(sql, args)
    })
    try {
      await expect(test.reserve({ ...support, completedFillBinding: createCompletedFillSubmitReservationBinding(scope) })).rejects.toThrow()
      expect(test.client.release).toHaveBeenCalledWith(true)
      expect(test.calls.some(call => call.sql === "ROLLBACK")).toBe(false)
      expect(test.legacyAuthorize).not.toHaveBeenCalled()
    } finally { proof.mockRestore() }
  })

  it("revalidates on the fenced transaction client before consuming and reserving", async () => {
    const test = await reviewedFixture()
    const scope = { ...test.reviewedIdentity, turnId: identity.fillTurnId, workerTaskId: "worker", executionId: "execution" }
    const proof = vi.spyOn(preArm, "readCompletedFillReservationAuthorityWithClient").mockImplementation(async (_pool, client, actual, sourceTurnId) => {
      expect(client).toBe(test.client)
      expect(actual).toEqual(scope)
      expect(sourceTurnId).toBe(source.sourceTurnId)
      expect(test.calls.some(call => call.sql.includes('FROM "submission_attempt"') && call.sql.includes("FOR UPDATE"))).toBe(true)
      return {
        approval: { status: "approved", consumedAt: null, scopeHash: test.reviewedIdentity.constraintHash,
          scope: { toolCallId: `application-submit:${identity.applicationTaskId}`, resourceHash: test.nowApproval().resourceHash } },
        material: { artifactHash: test.nowApproval().resourceHash, reviewedCoverLetter: privateContent },
      } as Awaited<ReturnType<typeof preArm.readCompletedFillReservationAuthorityWithClient>>
    })
    try {
      const completedFillBinding = createCompletedFillSubmitReservationBinding(scope)
      await expect(test.reserve({ ...support, completedFillBinding })).resolves.toMatchObject({ kind: "reserved" })
      expect(proof).toHaveBeenCalledOnce()
      expect(test.nowApproval().status).toBe("consumed")
      expect(test.legacyAuthorize).not.toHaveBeenCalled()
    } finally { proof.mockRestore() }
  })

  it("replays a consumed exact reservation read-only and requires the original execution boundary after submission", async () => {
    const test = await reviewedFixture()
    const scope = { ...test.reviewedIdentity, turnId: identity.fillTurnId, workerTaskId: "worker", executionId: "execution" }
    const completedFillBinding = createCompletedFillSubmitReservationBinding(scope)
    const proof = vi.spyOn(preArm, "readCompletedFillReservationAuthorityWithClient").mockImplementation(async () => ({
      approval: { status: "approved", consumedAt: null, scopeHash: test.reviewedIdentity.constraintHash,
        scope: { toolCallId: `application-submit:${identity.applicationTaskId}`, resourceHash: test.nowApproval().resourceHash } },
      material: { artifactHash: test.nowApproval().resourceHash, reviewedCoverLetter: privateContent },
    } as Awaited<ReturnType<typeof preArm.readCompletedFillReservationAuthorityWithClient>>))
    const marker = vi.spyOn(turnState, "hasExpectedApplicationSubmissionStartMarkerWithClient").mockResolvedValue(false)
    try {
      await expect(test.reserve({ ...support, completedFillBinding })).resolves.toMatchObject({ kind: "reserved" })
      vi.mocked(readSelectedJobReviewedArtifactWithClient).mockReset().mockResolvedValue(null)
      const start = test.calls.length
      await expect(test.reserve({ ...support, completedFillBinding })).resolves.toMatchObject({ kind: "replay", attempt: { state: "reserved" } })
      expect(test.calls.slice(start).some(call => /^(UPDATE|INSERT|DELETE)/.test(call.sql))).toBe(false)
      expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
      await expect(test.finish()).resolves.toMatchObject({ kind: "updated" })
      await expect(test.reserve({ ...support, completedFillBinding })).resolves.toEqual({ kind: "fenced" })
      expect(marker).toHaveBeenLastCalledWith(test.client, scope, "boundary")
      marker.mockResolvedValue(true)
      await expect(test.reserve({ ...support, completedFillBinding })).resolves.toMatchObject({ kind: "replay", attempt: { state: "submitted" } })
      expect(test.legacyAuthorize).not.toHaveBeenCalled()
      expect(test.calls.filter(call => call.sql.startsWith('INSERT INTO "submission_attempt"'))).toHaveLength(1)
    } finally { proof.mockRestore(); marker.mockRestore() }
  })

  it("rejects an invalid or mismatched private binding before any transaction", async () => {
    const test = await reviewedFixture()
    const scope = { ...test.reviewedIdentity, turnId: identity.fillTurnId, workerTaskId: "worker", executionId: "execution" }
    const completedFillBinding = createCompletedFillSubmitReservationBinding({ ...scope, userId: "foreign" })
    await expect(test.reserve({ ...support, completedFillBinding })).resolves.toEqual({ kind: "fenced" })
    expect(test.calls).toHaveLength(0)
    expect(test.legacyAuthorize).not.toHaveBeenCalled()
  })

  it("does not consume or fall back when current completed Fill proof is unavailable", async () => {
    const test = await reviewedFixture()
    const scope = { ...test.reviewedIdentity, turnId: identity.fillTurnId, workerTaskId: "worker", executionId: "execution" }
    const proof = vi.spyOn(preArm, "readCompletedFillReservationAuthorityWithClient").mockResolvedValue(null)
    try {
      await expect(test.reserve({ ...support, completedFillBinding: createCompletedFillSubmitReservationBinding(scope) })).resolves.toEqual({ kind: "fenced" })
      expect(test.nowApproval().status).toBe("approved")
      expect(test.attempt()).toBeNull()
      expect(test.legacyAuthorize).not.toHaveBeenCalled()
    } finally { proof.mockRestore() }
  })
})
