import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import { bindReviewedApplicationSubmissionMaterial, buildApplicationSubmissionManifest, hashAgentReceiptValue, hashApplicationSubmissionMaterial } from "@jobcopilot/shared"
import type { Pool } from "pg"

import { createApplicationSubmitRepository, type ReviewedReservationOptions, type SubmissionAttempt } from "./application-submit-repo.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { createCompletedFillSubmitReservationBinding } from "./reviewed-application-submit-material.js"
import { hasExactResolvedApplicationSubmitWaitWithClient } from "./reviewed-application-submit-derived-wait.js"
import type { ApplicationSubmitIdentity } from "../queue/application-submit-fence.js"
import { protocolScope, type ApprovalScopeInput } from "../runtime/approval/types.js"
import { readSelectedJobReviewedArtifactWithClient, type SelectedJobReviewedArtifact } from "../runtime/selected-job-reviewed-artifact-read.js"
import { hashArtifactContent } from "../runtime/subagents/artifact-adapters.js"

vi.mock("../runtime/selected-job-reviewed-artifact-read.js", () => ({ readSelectedJobReviewedArtifactWithClient: vi.fn() }))
vi.mock("./reviewed-application-submit-derived-wait.js", () => ({ hasExactResolvedApplicationSubmitWaitWithClient: vi.fn() }))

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
      if (sql.includes('FROM "agent_turns"')) return { rows: [{ id: identity.fillTurnId, input: options.turnInput ?? {} }], rowCount: 1 }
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
    const test = fixture({ turnInput: { executionIntent: { kind: "objective_task_graph_execution", version: 1 } } })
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

const source: SelectedJobReviewedArtifact = {
  sourceTurnId: "source-a", rootTaskId: "source-root", graphRevision: 7, jobId: identity.jobId,
  writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "review-call", version: 3, artifactId: "draft",
  reviewHash: `sha256:${"a".repeat(64)}`, contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: `sha256:${"c".repeat(64)}`,
  content: "Authoritative private draft.\nSecond line.",
}
const { content: privateContent, ...proof } = source
const reviewedTurn = { reviewedApplicationMaterialSource: {
  schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: source.sourceTurnId,
} }
const support = { reviewedSubmissionReady: true } as const

type ReviewedFixtureOptions = {
  hint?: unknown; lockedInput?: unknown; stopped?: boolean; expire?: boolean; staleAnswers?: boolean
  invalidTool?: boolean; failedReservation?: boolean; goalChanged?: boolean; inactive?: boolean
  completedFill?: boolean; unfinished?: boolean; missingWait?: boolean; consumed?: boolean
  checkpoint?: string; workerTaskId?: string; jobWorkflow?: string
  wrongQueueEvent?: boolean; missingOutbox?: boolean; occupiedExecution?: boolean; stopStage?: boolean
}

async function reviewedFixture(options: ReviewedFixtureOptions = {}) {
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
  const approvalId = options.completedFill ? `application-fill:${identity.applicationTaskId}:${identity.fillTurnId}` : identity.approvalId
  const reviewedIdentity = { ...identity, approvalId, constraintHash: await hashApprovalScope(protocolScope(scope, nonceHash)) }
  const digest = createHash("sha256").update(JSON.stringify([task.id, task.fillTurnId, approvalId])).digest("hex")
  const completedFillScope: ApplicationSubmissionStartScope = {
    ...reviewedIdentity, turnId: task.fillTurnId, workerTaskId: `apply-submit-${digest}`, executionId: "execution-a",
  }
  const stagedQueue = {
    applicationTaskId: task.id, userId: task.userId, jobId: task.jobId, sessionId: task.sessionId, fillTurnId: task.fillTurnId,
    receiptId: approvalId, constraintHash: reviewedIdentity.constraintHash, workerTaskId: completedFillScope.workerTaskId,
  }
  const { turnId: _turnId, ...expectedMarker } = completedFillScope
  const outbox = {
    id: `application-submit-outbox-${digest}`, topic: "application.submit.dispatch",
    aggregateId: task.sessionId, idempotencyKey: `application-submit:${digest}`,
    payload: { ...stagedQueue, submitPayload: {
      applicationTaskId: task.id, userId: task.userId, jobId: task.jobId, sessionId: task.sessionId, fillTurnId: task.fillTurnId,
      receiptId: approvalId, constraintHash: reviewedIdentity.constraintHash, operation: "submit",
      applyUrl: "https://example.test/isolated", personaId: "persona-a", resumePath: "",
    } },
  }
  const terminalTurn = {
    status: options.unfinished ? "in_progress" : "completed", rootTaskId: "root", leaseOwnerId: null, leaseStartedAt: null,
    leaseExpiresAt: null, leaseVersion: 2, revision: 9, completedAt: new Date("2000-01-01T00:05:00Z"),
  }
  const terminalKey = `turn:${task.fillTurnId}:event:turn-completed`
  const terminalEvent = {
    id: terminalKey, idempotencyKey: terminalKey, type: "turn.completed", actor: "orchestrator", taskId: "root",
    itemId: "final-item", correlationId: "final-step",
    payload: { turnId: task.fillTurnId, taskId: "root", finalItemId: "final-item",
      usage: { inputTokens: 10, outputTokens: 20, estimatedCostUsd: 0.01 } },
  }
  let recordedStart = false
  let approval = {
    ...scope, id: approvalId, taskId: identity.applicationTaskId, type: "submit_application", status: options.consumed ? "consumed" : "approved",
    scopeHash: reviewedIdentity.constraintHash, nonceHash, payload: values, title: "Submit", body: "Review before submission",
    createdAt: new Date("2000-01-01T00:00:01.000Z"), decidedAt: new Date("2000-01-01T00:00:02.000Z"),
    consumedAt: options.consumed ? new Date("2000-01-01T00:06:00.000Z") : null as Date | null,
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
  const browserEvent = { actor: "worker", createdAt: new Date("2000-01-01T00:01:00.000Z"), data: {
    schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1",
    userId: task.userId, sessionId: task.sessionId, fillTurnId: task.fillTurnId, applicationTaskId: task.id,
    fillerTaskId: "filler-a", attemptCount: 2, leaseOwner: "worker-a", leaseExpiresAt: "2000-01-01T00:02:00.000Z", ...proof,
  } }
  const calls: Array<{ sql: string; args: unknown[] }> = []
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    calls.push({ sql, args })
    const result = (rows: unknown[]) => ({ rows, rowCount: rows.length })
    if (sql === "BEGIN") { snapshot = { approval, attempt }; markerReads = 0 }
    if (sql === "ROLLBACK") { approval = snapshot.approval; attempt = snapshot.attempt }
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.includes("set_config")) return result([])
    if (sql.includes("pg_current_xact_id")) return result([{ transaction_id: "77" }])
    if (sql.startsWith('SELECT "input" FROM "agent_turns"')) {
      const input = markerReads++ === 0 ? options.hint ?? reviewedTurn : options.lockedInput ?? reviewedTurn
      return result([{ input }])
    }
    if (sql.includes('AS "sessionStatus"')) {
      if (options.inactive && sql.includes("app.checkpoint = 'browser_active'")) return result([])
      return result([{ sessionStatus: options.completedFill ? "waiting_for_user" : "running",
        turnStatus: options.completedFill ? terminalTurn.status : "waiting_for_approval", stopped: !!options.stopped }])
    }
    if (sql.startsWith('SELECT "status" FROM "agent_sessions"')) return result([{ status: "waiting_for_user" }])
    if (sql.startsWith('SELECT "status", "rootTaskId"')) return result([terminalTurn])
    if (sql.includes("'turn.completed', 'turn.failed', 'turn.interrupted'")) {
      return result(options.stopped ? [terminalEvent, { type: "turn.interrupt.requested" }] : [terminalEvent])
    }
    if (sql.includes('FROM "agent_items"') && sql.includes("final_answer")) return result([{ id: "final-item", stepId: "final-step" }])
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
    if (sql.includes('FROM "application_tasks"')) return result([{
      ...task, status: "filling", checkpoint: options.checkpoint ?? "browser_active", workerTaskId: options.workerTaskId ?? completedFillScope.workerTaskId,
    }])
    if (sql.includes('FROM "Job"')) return result([{ id: task.jobId, status: "saved", workflowState: options.jobWorkflow ?? "submitting" }])
    if (sql.includes('AS "uniqueIntent"')) {
      expect(args.slice(0, 3)).toEqual([task.id, approvalId, completedFillScope.workerTaskId])
      expect(JSON.parse(String(args[3]))).toEqual({ ...stagedQueue, approvalId })
      return result([{ uniqueIntent: true, exactIntent: !options.wrongQueueEvent }])
    }
    if (sql.includes('FROM "agent_outbox"')) {
      expect(args).toEqual([outbox.id, outbox.idempotencyKey, completedFillScope.workerTaskId])
      return result(options.missingOutbox ? [] : [outbox])
    }
    if (sql.includes("submission_execution_started")) {
      const expectedId = `evt_${completedFillScope.executionId}`
      return result(recordedStart ? [{ id: expectedId, actor: "worker",
        exact: args[2] === expectedId && JSON.parse(String(args[3])).executionId === expectedMarker.executionId }] : [])
    }
    if (sql.includes('FROM "application_task_events"') && sql.includes('WHERE "id" = $1')) {
      return result(options.occupiedExecution ? [{ id: args[0] }] : [])
    }
    if (sql.includes('FROM "application_task_events"') && sql.includes('WHERE "id" = ANY')) {
      return result(options.stopStage ? [{ id: (args[0] as string[])[0] }] : [])
    }
    if (sql.includes('FROM "application_task_events"')) return result([browserEvent])
    if (sql.includes('FROM "agent_artifact"')) return result([artifact])
    if (sql.includes('FROM "submission_attempt"')) return result(attempt ? [attempt] : [])
    if (sql.startsWith('INSERT INTO "submission_attempt"')) {
      if (options.failedReservation) throw { code: "23505" }
      attempt = { ...savedAttempt, id: String(args[0]), receiptId: String(args[3]), constraintHash: String(args[4]), artifactHash: String(args[5]) }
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
  vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(source)
  vi.mocked(hasExactResolvedApplicationSubmitWaitWithClient).mockReset().mockResolvedValue(!options.missingWait)
  const staged = { ...support, completedFillBinding: createCompletedFillSubmitReservationBinding(completedFillScope) }
  return {
    calls, client, completedFillScope, staged, legacyAuthorize, nowApproval: () => approval, attempt: () => attempt,
    reserve: (reviewed?: ReviewedReservationOptions) => repository.reserveAndConsume(reviewedIdentity, legacyAuthorize, reviewed),
    finish: async () => {
      recordedStart = true
      return repository.markSubmitted(reviewedIdentity, "synthetic-confirmation")
    },
  }
}

describe("reviewed Worker reservation", () => {
  it("reuses the real approval store to consume once after material revalidation and returns only private transient content", async () => {
    const test = await reviewedFixture()
    await expect(test.reserve(support)).resolves.toMatchObject({
      kind: "reserved", reviewedCoverLetter: privateContent, attempt: { receiptId: identity.approvalId },
    })
    expect(test.legacyAuthorize).not.toHaveBeenCalled()
    const index = (fragment: string) => test.calls.findIndex(call => call.sql.includes(fragment))
    const boundaries = [
      index('SELECT "input" FROM "agent_turns"'), index("pg_advisory_xact_lock"),
      index('FROM "agent_sessions"'), index('SELECT "id" FROM "agent_turns"'), index('FROM "sub_agent_tasks"'),
      index('FROM "application_tasks"'), index('FROM "Job"'), index('FROM "agent_approvals"'),
      index('FROM "agent_artifact"'), index('UPDATE "agent_approvals"'), index('INSERT INTO "submission_attempt"'), index("COMMIT"),
    ]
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

  it("keeps the existing two-argument caller outside reviewed fresh consumption", async () => {
    const test = await reviewedFixture()
    await expect(test.reserve()).resolves.toEqual({ kind: "fenced" })
    expect(test.legacyAuthorize).not.toHaveBeenCalled()
    expect(test.nowApproval().status).toBe("approved")
    expect(test.attempt()).toBeNull()
    expect(test.calls.some(call => call.sql.includes('FROM "agent_approvals"'))).toBe(false)
  })

  it.each([
    { hint: {} },
    { hint: {}, lockedInput: {} },
    { lockedInput: { reviewedApplicationMaterialSource: null } },
    { staleAnswers: true },
    { invalidTool: true },
    { stopped: true },
    { inactive: true },
  ])("closes a changed or removed marker, material, scope, or stopped occurrence before consumption %#", async options => {
    const test = await reviewedFixture(options)
    await expect(test.reserve(support)).resolves.toEqual({ kind: "fenced" })
    expect(test.legacyAuthorize).not.toHaveBeenCalled()
    expect(test.nowApproval().status).toBe("approved")
    expect(test.attempt()).toBeNull()
    expect(test.calls.some(call => /^(UPDATE "agent_approvals"|INSERT INTO "submission_attempt")/.test(call.sql))).toBe(false)
  })

  it("refuses a stale source before native receipt consumption or attempt insertion", async () => {
    const test = await reviewedFixture()
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(null)
    await expect(test.reserve(support)).resolves.toEqual({ kind: "fenced" })
    expect(test.nowApproval().status).toBe("approved")
    expect(test.attempt()).toBeNull()
    expect(test.calls.some(call => /^(UPDATE "agent_approvals"|INSERT INTO "submission_attempt")/.test(call.sql))).toBe(false)
  })

  it.each([
    [{ expire: true }, "approval_expired"],
    [{ goalChanged: true }, "approval_revision_mismatch"],
  ] as const)("retains native expiry and goal-revision checks on reviewed claims %#", async (options, code) => {
    const test = await reviewedFixture(options)
    await expect(test.reserve(support)).rejects.toMatchObject({ code })
    expect(test.nowApproval().status).toBe("approved")
    expect(test.attempt()).toBeNull()
    expect(test.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it("rechecks native receipt expiry after the current source proof returns", async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2099-01-02T03:04:00.000Z"))
      const test = await reviewedFixture()
      vi.mocked(readSelectedJobReviewedArtifactWithClient).mockImplementation(async () => {
        vi.setSystemTime(new Date("2099-01-02T03:04:05.001Z"))
        return source
      })
      await expect(test.reserve(support)).rejects.toMatchObject({ code: "approval_expired" })
      expect(test.nowApproval().status).toBe("approved")
      expect(test.attempt()).toBeNull()
      expect(test.calls.some(call => call.sql.startsWith('UPDATE "agent_approvals"'))).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it("rolls back consumption if the exact reservation cannot be inserted", async () => {
    const test = await reviewedFixture({ failedReservation: true })
    await expect(test.reserve(support)).rejects.toMatchObject({ code: "idempotency_replay" })
    expect(test.nowApproval().status).toBe("approved")
    expect(test.attempt()).toBeNull()
    expect(test.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it("replays the exact committed consumed receipt without a current source read, raw material or another write", async () => {
    const test = await reviewedFixture()
    await expect(test.reserve(support)).resolves.toMatchObject({ kind: "reserved" })
    const index = test.calls.length
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockReset()
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(null)
    const replay = await test.reserve()
    expect(replay).toEqual({ kind: "replay", attempt: test.attempt(), artifactHash: test.nowApproval().resourceHash })
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
    expect(test.calls.slice(index).some(call => /^(UPDATE|INSERT|DELETE)/.test(call.sql))).toBe(false)
  })
})

describe("private completed Fill reservation", () => {
  it("rechecks the terminal and exact derived wait with the approval and material under the original lock order", async () => {
    const test = await reviewedFixture({ completedFill: true })
    await expect(test.reserve(support)).resolves.toEqual({ kind: "fenced" })
    expect(hasExactResolvedApplicationSubmitWaitWithClient).not.toHaveBeenCalled()
    expect(test.nowApproval().status).toBe("approved")
    const start = test.calls.length

    await expect(test.reserve(test.staged)).resolves.toMatchObject({
      kind: "reserved", reviewedCoverLetter: privateContent, attempt: { receiptId: test.completedFillScope.approvalId },
    })
    expect(hasExactResolvedApplicationSubmitWaitWithClient).toHaveBeenCalledExactlyOnceWith(test.client, test.completedFillScope, 9)
    expect(readSelectedJobReviewedArtifactWithClient).toHaveBeenCalledExactlyOnceWith(test.client, {
      userId: identity.userId, sessionId: identity.sessionId, jobId: identity.jobId, sourceTurnId: source.sourceTurnId,
    })
    const calls = test.calls.slice(start).map(({ sql }) => sql)
    const bounds = [
      "BEGIN", "pg_advisory_xact_lock", 'SELECT "id" FROM "agent_sessions"', 'SELECT "id" FROM "agent_turns"',
      'FROM "sub_agent_tasks" AS filler', 'SELECT "sessionId", "fillTurnId"', 'SELECT "id" FROM "Job"',
      'FROM "submission_attempt"', 'SELECT "status", "rootTaskId"', 'FROM "agent_approvals"', 'AS "uniqueIntent"',
      'FROM "agent_outbox"', 'FROM "agent_artifact"', 'UPDATE "agent_approvals"', 'INSERT INTO "submission_attempt"', "COMMIT",
    ].map(fragment => calls.findIndex(sql => sql.includes(fragment)))
    expect(bounds.every((value, index) => value > (bounds[index - 1] ?? -1))).toBe(true)
    expect(calls.filter(sql => sql.includes("pg_advisory_xact_lock"))).toHaveLength(1)
    expect(calls.filter(sql => sql.includes('SELECT "id" FROM "agent_turns"') && sql.includes("FOR UPDATE"))).toHaveLength(3)
    expect(calls.filter(sql => sql.includes('FROM "submission_attempt"'))).toHaveLength(1)
    expect(test.legacyAuthorize).not.toHaveBeenCalled()
  })

  it.each([
    { unfinished: true }, { stopped: true }, { missingWait: true }, { checkpoint: "submission_authorized" },
    { workerTaskId: "successor-worker" }, { jobWorkflow: "queued" }, { hint: {}, lockedInput: {} },
    { lockedInput: { reviewedApplicationMaterialSource: null } }, { staleAnswers: true },
    { wrongQueueEvent: true }, { missingOutbox: true }, { occupiedExecution: true }, { stopStage: true }, { consumed: true },
  ] satisfies ReviewedFixtureOptions[])("fences stale or ineligible evidence without consumption or legacy authorization %#", async overrides => {
    const test = await reviewedFixture({ completedFill: true, ...overrides })
    await expect(test.reserve(test.staged)).resolves.toEqual({ kind: "fenced" })
    expect(test.nowApproval().status).toBe("consumed" in overrides ? "consumed" : "approved")
    expect(test.attempt()).toBeNull()
    expect(test.calls.some(call => /^(UPDATE "agent_approvals"|INSERT INTO "submission_attempt")/.test(call.sql))).toBe(false)
    expect(test.legacyAuthorize).not.toHaveBeenCalled()
  })

  it("checks expiry again after reading material and rolls back a failed reservation write", async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2099-01-02T03:04:00.000Z"))
      const expired = await reviewedFixture({ completedFill: true })
      vi.mocked(readSelectedJobReviewedArtifactWithClient).mockImplementation(async () => {
        vi.setSystemTime(new Date("2099-01-02T03:04:05.001Z"))
        return source
      })
      await expect(expired.reserve(expired.staged)).rejects.toMatchObject({ code: "approval_expired" })
      expect(expired.calls.some(call => call.sql.startsWith('UPDATE "agent_approvals"'))).toBe(false)
      expect(expired.nowApproval().status).toBe("approved")
      expect(expired.attempt()).toBeNull()
    } finally {
      vi.useRealTimers()
    }

    const failed = await reviewedFixture({ completedFill: true, failedReservation: true })
    await expect(failed.reserve(failed.staged)).rejects.toMatchObject({ code: "idempotency_replay" })
    expect(failed.nowApproval().status).toBe("approved")
    expect(failed.attempt()).toBeNull()
    expect(failed.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it("replays the matching reservation without a second write and requires the exact execution for a confirmed replay", async () => {
    const test = await reviewedFixture({ completedFill: true })
    await expect(test.reserve(test.staged)).resolves.toMatchObject({ kind: "reserved" })
    await expect(test.reserve(test.staged)).resolves.toMatchObject({ kind: "replay", attempt: { state: "reserved" } })
    await expect(test.finish()).resolves.toMatchObject({ kind: "updated" })

    const wrongExecution = createCompletedFillSubmitReservationBinding({ ...test.completedFillScope, executionId: "other-execution" })
    await expect(test.reserve({ ...support, completedFillBinding: wrongExecution })).resolves.toEqual({ kind: "fenced" })
    await expect(test.reserve(test.staged)).resolves.toMatchObject({
      kind: "replay", attempt: { state: "submitted", responseRef: "synthetic-confirmation" },
    })
    expect(test.calls.filter(call => call.sql.startsWith('UPDATE "agent_approvals"'))).toHaveLength(1)
    expect(test.calls.filter(call => call.sql.startsWith('INSERT INTO "submission_attempt"'))).toHaveLength(1)
    expect(test.legacyAuthorize).not.toHaveBeenCalled()
  })
})
