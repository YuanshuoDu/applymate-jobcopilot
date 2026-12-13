import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import type { Page } from "playwright-core"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import { bindReviewedApplicationSubmissionMaterial, buildApplicationSubmissionManifest, hashAgentReceiptValue, hashApplicationSubmissionMaterial } from "@jobcopilot/shared"
import { protocolScope, type ApprovalScopeInput } from "../runtime/approval/types.js"
import { hashArtifactContent } from "../runtime/subagents/artifact-adapters.js"
import * as artifactAdapters from "../runtime/subagents/artifact-adapters.js"
import { readSelectedJobReviewedArtifactWithClient, type SelectedJobReviewedArtifact } from "../runtime/selected-job-reviewed-artifact-read.js"
import { reviewedMaterialWasFilled } from "../runtime/subagents/application-fill-reviewed-readback.js"
import type { SubagentLease } from "../runtime/subagents/types.js"
import { acknowledgeApplicationFillCancellation, completeApplicationFillForReview, failApplicationFillBeforeBrowser, persistApplicationFillWait } from "./application-task-completion.js"

vi.mock("../runtime/selected-job-reviewed-artifact-read.js", () => ({ readSelectedJobReviewedArtifactWithClient: vi.fn() }))

const reviewedProof: SelectedJobReviewedArtifact = {
  sourceTurnId: "source-a", rootTaskId: "source-root", graphRevision: 7, jobId: "job-a",
  writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "receipt", artifactId: "draft", version: 3,
  reviewHash: `sha256:${"a".repeat(64)}`, contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: `sha256:${"c".repeat(64)}`,
  content: "Authoritative private draft.\nSecond line.",
}
const { content: reviewedText, ...proofIdentity } = reviewedProof
const marker = { reviewedApplicationMaterialSource: {
  schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: reviewedProof.sourceTurnId,
} }

async function observeReviewedField(lease: SubagentLease) {
  const page = { locator: () => ({
    count: async () => 1,
    isVisible: async () => true,
    evaluate: async (read: (el: Element) => unknown) => read({ tagName: "TEXTAREA", value: reviewedText } as unknown as Element),
  }) } as unknown as Pick<Page, "locator">
  const readback = await reviewedMaterialWasFilled(page, {
    status: "manual", error: null, durationMs: 1, reviewReady: true,
    log: [{ field: "coverLetter", selector: "#reviewed-letter", action: "fill" }],
  }, reviewedProof, lease, "application-a")
  if (!readback) throw new Error("Expected actual reviewed readback in test")
  return readback
}

type FillTaskFixture = { id: string; jobId: string; resumeId: string | null; coverLetterId: string | null; confirmedAnswers: unknown }
type ApprovalMismatch = "turn" | "user" | "session" | "task" | "legacy_child" | "job" | "scope" | "payload" | "consumed"
type ApprovalFixtureRow = {
  id: string; userId: string; sessionId: string; turnId: string; jobId: string; type: string; taskId: string
  status: string; toolCallId: string; payload: unknown; resourceHash: string; materialHash: string
  answersHash: string; scopeHash: string; nonceHash: string; revision: number; expiresAt: Date
}

function taskPayload(task: FillTaskFixture) {
  return { applicationTaskId: task.id, jobId: task.jobId, resumeId: task.resumeId, coverLetterId: task.coverLetterId }
}

async function artifactFixture(task: FillTaskFixture, userId: string, mismatch = false, reviewed = false) {
  const payload = taskPayload(task), answersHash = await hashAgentReceiptValue("answers", task.confirmedAnswers ?? null)
  const material = reviewed ? await bindReviewedApplicationSubmissionMaterial(payload, proofIdentity) : null
  const content = material ? buildApplicationSubmissionManifest(material, answersHash)
    : { schemaVersion: "agent-harness.application-submission.v1", ...payload, answersHash }
  const hash = hashArtifactContent(content), artifactId = `application:${task.id}`, taskRef = `application-task:${task.id}`
  return {
    id: artifactId, userId, jobId: task.jobId, artifactType: "application", lifecycle: "base", baseId: artifactId,
    baseHash: hash, content, hash: mismatch ? "sha256:wrong-artifact-hash" : hash,
    constraintHash: hashArtifactContent({ applicationTaskId: task.id, jobId: task.jobId }),
    provenanceRefs: [taskRef], evidenceRefs: [taskRef], previousHash: null, version: 1,
    answersHash, payload, materialHash: material ? (await hashApplicationSubmissionMaterial(material))! : await hashAgentReceiptValue("material", payload),
  }
}

async function approvalFixture(
  task: FillTaskFixture, status: string, revision: number, mismatch?: ApprovalMismatch, reviewed = false,
): Promise<ApprovalFixtureRow> {
  const artifact = await artifactFixture(task, "user-a", false, reviewed)
  const row = {
    id: `application-fill:${task.id}:turn-a`, userId: "user-a", sessionId: "session-a", turnId: "turn-a", jobId: task.jobId,
    type: "submit_application", taskId: task.id, status, toolCallId: `application-submit:${task.id}`,
    payload: artifact.payload, resourceHash: artifact.hash.slice("sha256:".length), materialHash: artifact.materialHash, answersHash: artifact.answersHash,
    nonceHash: "d".repeat(64), revision, expiresAt: new Date("2099-11-01T00:00:00.000Z"), scopeHash: "",
  }
  if (mismatch === "turn") row.turnId = "foreign-turn"
  if (mismatch === "user") row.userId = "foreign-user"
  if (mismatch === "session") row.sessionId = "foreign-session"
  if (mismatch === "task") row.taskId = "foreign-task"
  if (mismatch === "legacy_child") row.taskId = "filler-task"
  if (mismatch === "job") row.jobId = "foreign-job"
  if (mismatch === "scope") row.resourceHash = "sha256:foreign-resource-hash"
  if (mismatch === "payload") row.payload = { ...artifact.payload, applicationTaskId: "foreign-application" }
  if (mismatch === "consumed") row.status = "consumed"
  const scope: ApprovalScopeInput = {
    userId: row.userId, sessionId: row.sessionId, turnId: row.turnId, jobId: row.jobId,
    toolCallId: row.toolCallId, action: "submit_application", resourceHash: row.resourceHash,
    materialHash: row.materialHash, answersHash: row.answersHash, revision: row.revision, expiresAt: row.expiresAt,
  }
  row.scopeHash = await hashApprovalScope(protocolScope(scope, row.nonceHash))
  return row
}

function fixture(options: {
  subtaskLive?: boolean; subtaskOwnerUserId?: string; subtaskOwner?: string; subtaskAttempt?: number; subtaskInterrupted?: boolean; appStatus?: string; appCheckpoint?: string; appTurnId?: string; sessionStatus?: string
  turnStatus?: string; turnMissing?: boolean; completionApprovalStatus?: string; approvalMismatch?: ApprovalMismatch; artifactMismatch?: boolean; initialQuestion?: unknown
  reviewed?: boolean; historical?: boolean; lockedInput?: unknown; hintInput?: unknown
  leaseLiveAtApproval?: boolean; waitTurnConflict?: boolean; existingLegacyManifest?: boolean; browserStarted?: boolean
} = {}) {
  const lease = {
    id: "filler-task", userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", parentTaskId: "root-a",
    role: "application_filler", taskType: "application_fill_for_review", status: "running", attemptCount: 2, maxAttempts: 3,
    leaseOwner: "worker-a", leaseExpiresAt: new Date("2026-11-01T00:00:00.000Z"), interruptRequestedAt: null,
    signal: new AbortController().signal, ownerId: "worker-a", goal: "Fill for review", path: "/root/filler", depth: 1,
    constraints: [], successCriteria: [], allowedActions: [], context: {}, expectedOutputSchema: {}, result: null, failureReason: null,
    budgetSnapshot: {}, toolPolicySnapshot: {},
  } satisfies SubagentLease
  const defaultInput = options.reviewed ? marker : {}
  const turn = { id: "turn-a", status: options.turnStatus ?? "in_progress", revision: options.turnStatus === "waiting_for_approval" ? 5 : 4,
    input: options.lockedInput ?? defaultInput }
  const binding = {
    actor: "worker", data: {
      schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1",
      userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId, applicationTaskId: "application-a",
      fillerTaskId: lease.id, attemptCount: options.historical ? lease.attemptCount - 1 : lease.attemptCount,
      leaseOwner: options.historical ? "prior-worker" : lease.ownerId, leaseExpiresAt: lease.leaseExpiresAt.toISOString(),
      ...proofIdentity,
    },
  }
  const task = { id: "application-a", userId: "user-a", sessionId: "session-a", jobId: "job-a", fillTurnId: options.appTurnId ?? "turn-a",
    fillTurnSessionId: "session-a", fillTurnUserId: "user-a", status: options.appStatus ?? "filling",
    checkpoint: options.appCheckpoint ?? "browser_active", resumeId: "resume-a", coverLetterId: null, confirmedAnswers: { eligible: "yes" }, question: options.initialQuestion ?? null }
  const calls: Array<{ sql: string; values?: readonly unknown[] }> = []
  const original = { task: { ...task }, turn: { ...turn } }
  const client = {
    query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      calls.push({ sql, values })
      if (sql === "ROLLBACK") { Object.assign(task, original.task); Object.assign(turn, original.turn) }
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 }
      if (sql.includes("set_config")) return { rows: [{ set_config: "user-a" }], rowCount: 1 }
      if (sql.includes("pg_current_xact_id")) return { rows: [{ transaction_id: "1" }], rowCount: 1 }
      if (sql.startsWith('SELECT "input" FROM "agent_turns"')) {
        return options.turnMissing ? { rows: [], rowCount: 0 } : { rows: [{ input: options.hintInput ?? defaultInput }], rowCount: 1 }
      }
      if (sql.startsWith('SELECT "id" FROM "agent_sessions"') && sql.includes('"status" IN (')) return sql.includes(`'${options.sessionStatus ?? "running"}'`)
        ? { rows: [{ id: "session-a" }], rowCount: 1 } : { rows: [], rowCount: 0 }
      if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: "session-a" }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns"') && sql.includes('SELECT "id", "status", "revision"')) return options.turnMissing ? { rows: [], rowCount: 0 } : { rows: [turn], rowCount: 1 }
      if (sql.includes('FROM "agent_turns"') && sql.includes('SELECT "id"')) return { rows: [{ id: "turn-a" }], rowCount: 1 }
      if (sql.includes('FROM "sub_agent_tasks" AS "subtask"')) {
        const userId = values[6]
        const missingInterrupt = sql.includes('"interruptRequestedAt" IS NOT NULL') && !options.subtaskInterrupted
        return options.subtaskLive === false || missingInterrupt || userId !== (options.subtaskOwnerUserId ?? "user-a")
          || values[3] !== (options.subtaskOwner ?? lease.ownerId) || values[4] !== (options.subtaskAttempt ?? lease.attemptCount)
          ? { rows: [], rowCount: 0 } : { rows: [{ id: lease.id }], rowCount: 1 }
      }
      if (sql.startsWith('SELECT "id" FROM "sub_agent_tasks"')) {
        return options.leaseLiveAtApproval === false ? { rows: [], rowCount: 0 } : { rows: [{ id: lease.id }], rowCount: 1 }
      }
      if (sql.includes('FROM "application_task_events"') && sql.includes("reviewed_application_fill_browser_started")) {
        const rows = options.reviewed ? [binding] : options.browserStarted ? [{ actor: "worker", data: {} }] : []
        return { rows, rowCount: rows.length }
      }
      if (sql.includes('FROM "application_tasks"')) return { rows: [task], rowCount: 1 }
      if (sql.startsWith('UPDATE "application_tasks"')) {
        if (sql.includes("'turn_stopped_before_submit'")) { task.status = "cancelled"; task.checkpoint = "turn_stopped_before_submit" }
        else if (sql.includes("'fill_prestart_failed'")) { task.status = "failed"; task.checkpoint = "fill_prestart_failed" }
        else {
          task.status = String(values[0] === task.id && sql.includes("'waiting_for_authorization'") ? "waiting_for_authorization" : "waiting_for_user")
          task.checkpoint = String(values[0] === task.id && sql.includes("'form_filled'") ? "form_filled" : values[3] ?? task.checkpoint)
          if (sql.includes('"question" = NULL')) task.question = null
        }
        return { rows: [{ id: task.id }], rowCount: 1 }
      }
      if (sql.startsWith('INSERT INTO "agent_artifact"')) {
        if (options.existingLegacyManifest) return { rows: [], rowCount: 0 }
        const [id, userId, jobId, artifactType, hash, content, , constraintHash, provenanceRefs, evidenceRefs] = values
        return { rows: [{ id, userId, jobId, artifactType, lifecycle: "base", baseId: id, baseHash: hash,
          content: JSON.parse(String(content)) as unknown, hash, constraintHash, provenanceRefs, evidenceRefs, previousHash: null,
          version: 1, createdAt: new Date(), updatedAt: new Date() }], rowCount: 1 }
      }
      if (sql.startsWith('INSERT INTO "agent_approvals"')) {
        const [id, sessionId, taskId, userId, turnId, toolCallId, jobId, type, title, body, , payload, resourceHash, materialHash, answersHash, scopeHash, nonceHash, revision, expiresAt] = values
        return { rows: [{ id, sessionId, taskId, userId, turnId, toolCallId, jobId, type, status: "pending", title, body, payload: JSON.parse(String(payload)),
          resourceHash, materialHash, answersHash, scopeHash, nonceHash, revision, expiresAt, decidedAt: null, consumedAt: null, createdAt: new Date() }], rowCount: 1 }
      }
      if (sql.includes('FROM "agent_artifact"')) return {
        rows: [await artifactFixture(task, lease.userId, options.artifactMismatch, options.reviewed && !options.existingLegacyManifest)], rowCount: 1,
      }
      if (sql.includes('FROM "agent_approvals"')) return options.completionApprovalStatus
        ? { rows: [await approvalFixture(task, options.completionApprovalStatus, turn.revision - 1, options.approvalMismatch, options.reviewed)], rowCount: 1 }
        : { rows: [], rowCount: 0 }
      if (sql.includes('SELECT "id" FROM "Job"')) return { rows: [{ id: "job-a" }], rowCount: 1 }
      if (sql.includes("UPDATE \"agent_turns\" SET \"status\" = 'waiting_for_approval'")) {
        turn.status = "waiting_for_approval"; turn.revision += 1; return { rows: [{ id: turn.id }], rowCount: 1 }
      }
      if (sql.includes('UPDATE "agent_turns" SET "status" = \'waiting_for_user\'')) {
        if (options.waitTurnConflict) return { rows: [], rowCount: 0 }
        turn.status = "waiting_for_user"; turn.revision += 1; return { rows: [{ id: turn.id }], rowCount: 1 }
      }
      if (sql.includes('UPDATE "agent_sessions" SET "eventSequence"')) return { rows: [{ eventSequence: "12" }], rowCount: 1 }
      if (sql.includes('INSERT INTO "application_task_events"')) return { rows: [], rowCount: 1 }
      if (sql.includes('INSERT INTO "agent_transcript_events"') || sql.includes('INSERT INTO "agent_events"') || sql.includes('INSERT INTO "agent_outbox"') || sql.includes('INSERT INTO "agent_items"')) return { rows: [], rowCount: 1 }
      if (sql.startsWith('UPDATE "agent_sessions"')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool
  return { lease, turn, task, client, pool, calls }
}

describe("ApplicationTask fill completion", () => {
  it("does not fall back to legacy completion when a reviewed browser start outlives its marker", async () => {
    const test = fixture({ browserStarted: true })
    const outcome = await completeApplicationFillForReview(test.pool, { lease: test.lease })
    expect(outcome.status).not.toBe("completed")
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "agent_artifact"'))).toBe(false)
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "agent_approvals"'))).toBe(false)
  })
  it("rejects malformed artifact hashes and rolls back before issuing an approval", async () => {
    const test = fixture()
    const hash = vi.spyOn(artifactAdapters, "hashArtifactContent").mockReturnValueOnce(`sha256:${"a".repeat(64)}\n`)

    try {
      await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).rejects.toThrow("Application submission artifact hash is invalid")
    } finally { hash.mockRestore() }

    expect(test.calls.some(call => call.sql.includes('INSERT INTO "agent_approvals"'))).toBe(false)
    expect(test.calls.some(call => call.sql === "ROLLBACK")).toBe(true)
  })

  it("commits the exact bound Turn, task, artifact, approval wait, and session on one client in lock order", async () => {
    const test = fixture()
    const now = new Date()

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, now })).resolves.toEqual({ status: "completed" })

    const locks = test.calls.filter(call => call.sql.includes("FOR UPDATE")).map(call => call.sql)
    const first = (fragment: string) => locks.findIndex(sql => sql.includes(fragment))
    expect(first('FROM "agent_sessions"')).toBeLessThan(first('FROM "agent_turns"'))
    expect(first('FROM "agent_turns"')).toBeLessThan(first('FROM "sub_agent_tasks"'))
    expect(first('FROM "sub_agent_tasks"')).toBeLessThan(first('FROM "application_tasks"'))
    expect(test.pool.connect).toHaveBeenCalledOnce()
    expect(test.calls.filter(call => call.sql === "BEGIN")).toHaveLength(1)
    expect(test.calls.some(call => call.sql.includes("ON CONFLICT DO NOTHING RETURNING"))).toBe(true)
    const approvalInsert = test.calls.find(call => call.sql.includes('INSERT INTO "agent_approvals"'))
    const artifactInsert = test.calls.find(call => call.sql.includes('INSERT INTO "agent_artifact"'))
    expect(approvalInsert?.values?.[2]).toBe("application-a")
    expect(approvalInsert?.values?.[4]).toBe("turn-a")
    expect(approvalInsert?.values?.[12]).toMatch(/^[a-f0-9]{64}$/)
    expect(approvalInsert?.values?.[12]).toBe(String(artifactInsert?.values?.[4]).slice("sha256:".length))
    expect(artifactInsert?.values?.[4]).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "application_task_events"') && call.sql.includes("'form_filled'") && call.values?.[1] === "application-a")).toBe(true)
    expect(test.calls.some(call => call.sql.includes('FROM "application_tasks"') && call.values?.slice(0, 3).join(",") === "turn-a,session-a,user-a")).toBe(true)
    expect(test.calls.some(call => call.sql.includes('UPDATE "agent_sessions" SET "status" = \'waiting_for_user\''))).toBe(true)
  })

  it("issues v2 only after exact readback and the same fenced lease, with a legacy-shaped public payload", async () => {
    const test = fixture({ reviewed: true })
    const reviewedFillReadback = await observeReviewedField(test.lease)
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(reviewedProof)

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, reviewedFillReadback }))
      .resolves.toEqual({ status: "completed" })

    const position = (query: string) => test.calls.findIndex(call => call.sql.includes(query))
    const boundaries = [
      position('SELECT "input" FROM "agent_turns"'), position("pg_advisory_xact_lock"),
      position('SELECT "id" FROM "agent_sessions"'), position('SELECT "id", "status", "revision", "input" FROM "agent_turns"'),
      position('FROM "sub_agent_tasks" AS "subtask"'), position('FROM "application_tasks"'),
      position("reviewed_application_fill_browser_started"), position('INSERT INTO "agent_artifact"'),
      position('SELECT "id" FROM "sub_agent_tasks"'), position('INSERT INTO "agent_approvals"'), position("COMMIT"),
    ]
    expect(boundaries.every(index => index >= 0)).toBe(true)
    expect(boundaries).toEqual([...boundaries].sort((a, b) => a - b))
    expect(test.pool.connect).toHaveBeenCalledOnce()
    expect(readSelectedJobReviewedArtifactWithClient).toHaveBeenLastCalledWith(test.client, {
      userId: "user-a", sessionId: "session-a", jobId: "job-a", sourceTurnId: "source-a",
    })
    const manifest = test.calls[boundaries[7]!]!.values
    const approval = test.calls[boundaries[9]!]!.values
    const material = await bindReviewedApplicationSubmissionMaterial(taskPayload(test.task), proofIdentity)
    expect(JSON.parse(String(manifest?.[5]))).toEqual(buildApplicationSubmissionManifest(material, approval?.[14]))
    expect(approval?.[13]).toEqual(await hashApplicationSubmissionMaterial(material))
    expect(JSON.parse(String(approval?.[11]))).toEqual(taskPayload(test.task))
    const publicWrites = test.calls.filter(call => call.sql.includes('INSERT INTO "agent_transcript_events"') || call.sql.includes('INSERT INTO "agent_events"'))
    expect(JSON.stringify([...publicWrites, approval?.[11]])).not.toContain(reviewedFillReadback.reviewedCoverLetterHash)
    expect(JSON.stringify(test.calls)).not.toContain(reviewedText)
    expect(test.task.checkpoint).toBe("form_filled")
  })

  it.each(["missing", "forged", "drift", "content", "racing-marker", "removed-marker", "malformed-marker"] as const)(
    "persists a scoped stale-review wait without any manifest or approval after %s",
    async fault => {
      const test = fixture({
        reviewed: true,
        ...(fault === "racing-marker" ? { hintInput: {} } : {}),
        ...(fault === "removed-marker" ? { hintInput: {}, lockedInput: {} } : {}),
        ...(fault === "malformed-marker" ? { hintInput: { reviewedApplicationMaterialSource: {} }, lockedInput: { reviewedApplicationMaterialSource: {} } } : {}),
      })
      const readback = fault === "missing" || fault === "removed-marker" ? undefined : await observeReviewedField(test.lease)
      const reviewedFillReadback = fault === "forged" && readback ? { ...readback } : readback
      const current = fault === "drift" ? null : fault === "content" ? { ...reviewedProof, content: "different live body" } : reviewedProof
      vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(current)
      await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, reviewedFillReadback }))
        .resolves.toEqual({ status: "waiting" })

      expect(test.task.checkpoint).toBe("form_answer_required")
      const wait = test.calls.find(call => call.sql.includes('INSERT INTO "application_task_events"'))
      expect(JSON.parse(String(wait?.values?.[4]))).toMatchObject({ reason: "stale_review", turnId: "turn-a" })
      expect(test.calls.some(call => call.sql.includes('INSERT INTO "agent_artifact"') || call.sql.includes('INSERT INTO "agent_approvals"'))).toBe(false)
      expect(test.calls.at(-1)?.sql).toBe("COMMIT")
    },
  )

  it("keeps a conflicting immutable legacy manifest and waits for review without issuing v2", async () => {
    const test = fixture({ reviewed: true, existingLegacyManifest: true })
    const reviewedFillReadback = await observeReviewedField(test.lease)
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(reviewedProof)
    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, reviewedFillReadback }))
      .resolves.toEqual({ status: "waiting" })
    expect(test.task.checkpoint).toBe("form_answer_required")
    expect(test.calls.some(call => call.sql.includes('FROM "agent_artifact"'))).toBe(true)
    expect(test.calls.some(call => call.sql.includes("'form_filled'") || call.sql.includes('INSERT INTO "agent_approvals"'))).toBe(false)
    expect(test.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("rolls back stale-review wait writes when the Turn wait cannot commit", async () => {
    const test = fixture({ reviewed: true, waitTurnConflict: true })
    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "conflict" })
    expect(test.calls.at(-1)?.sql).toBe("ROLLBACK")
    expect(test.task.checkpoint).toBe("browser_active")
    expect(test.turn.status).toBe("in_progress")
  })

  it("rolls back the review checkpoint and manifest when the lease expires before issuance", async () => {
    const test = fixture({ reviewed: true, leaseLiveAtApproval: false })
    const reviewedFillReadback = await observeReviewedField(test.lease)
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(reviewedProof)
    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, reviewedFillReadback }))
      .resolves.toEqual({ status: "stale" })

    expect(test.calls.some(call => call.sql.includes('INSERT INTO "agent_artifact"'))).toBe(true)
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "agent_approvals"'))).toBe(false)
    expect(test.calls.at(-1)?.sql).toBe("ROLLBACK")
    expect(test.task.checkpoint).toBe("browser_active")
  })

  it("acknowledges exact reviewed replay across a new lease without issuing another approval", async () => {
    const test = fixture({
      reviewed: true, historical: true, completionApprovalStatus: "pending",
      turnStatus: "waiting_for_approval", appStatus: "waiting_for_authorization", appCheckpoint: "form_filled",
    })
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(reviewedProof)
    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "completed" })
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(null)
    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "conflict" })
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
    expect(test.task.checkpoint).toBe("form_filled")
  })

  it("completes the exact bound fill while its parent Turn waits for the TaskGraph child", async () => {
    const test = fixture({ turnStatus: "waiting_for_dependency" })

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "completed" })

    expect(test.turn.status).toBe("waiting_for_approval")
    expect(test.calls.some(call => call.sql.includes('UPDATE "agent_turns" SET "status" = \'waiting_for_approval\'') && call.values?.[0] === "turn-a")).toBe(true)
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "agent_approvals"') && call.values?.[4] === "turn-a")).toBe(true)
    expect(test.calls.filter(call => call.sql.startsWith("BEGIN"))).toHaveLength(1)
  })

  it("clears the resolved question on successful completion while preserving confirmed answers", async () => {
    const now = new Date()
    const priorQuestion = { waitId: "resolved-wait", detail: "required_field" }
    const test = fixture({ turnStatus: "queued", initialQuestion: priorQuestion })
    test.lease.leaseExpiresAt = new Date(now.getTime() + 60_000)
    const confirmedAnswers = test.task.confirmedAnswers

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, now })).resolves.toEqual({ status: "completed" })

    const taskUpdate = test.calls.find(call => call.sql.startsWith('UPDATE "application_tasks"'))
    expect(taskUpdate?.sql).toContain('"question" = NULL')
    expect(taskUpdate?.sql).not.toContain('"confirmedAnswers"')
    expect(test.task.question).toBeNull()
    expect(test.task.confirmedAnswers).toEqual(confirmedAnswers)
    expect(test.calls.filter(call => call.sql.includes('INSERT INTO "agent_approvals"'))).toHaveLength(1)

    const stale = fixture({ turnStatus: "queued", initialQuestion: priorQuestion, subtaskLive: false })
    stale.lease.leaseExpiresAt = new Date(now.getTime() + 60_000)
    await expect(completeApplicationFillForReview(stale.pool, { lease: stale.lease, now })).resolves.toEqual({ status: "stale" })
    expect(stale.task.question).toEqual(priorQuestion)
    expect(stale.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("completes a queued Turn only under the exact live child lease and creates the review approval", async () => {
    const now = new Date()
    const test = fixture({ turnStatus: "queued" })
    test.lease.leaseExpiresAt = new Date(now.getTime() + 60_000)

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, now })).resolves.toEqual({ status: "completed" })

    const locks = test.calls.filter(call => call.sql.includes("FOR UPDATE")).map(call => call.sql)
    expect(locks.findIndex(sql => sql.includes('FROM "agent_turns"'))).toBeLessThan(locks.findIndex(sql => sql.includes('FROM "sub_agent_tasks"')))
    expect(locks.findIndex(sql => sql.includes('FROM "sub_agent_tasks"'))).toBeLessThan(locks.findIndex(sql => sql.includes('FROM "application_tasks"')))
    const childLeaseLock = test.calls.find(call => call.sql.includes('FROM "sub_agent_tasks" AS "subtask"'))
    expect(childLeaseLock?.sql).toContain('"subtask"."id" = $1 AND "subtask"."sessionId" = $2 AND "subtask"."turnId" = $3')
    expect(childLeaseLock?.sql).toContain('"subtask"."leaseOwner" = $4')
    expect(childLeaseLock?.sql).toContain('"subtask"."attemptCount" = $5')
    expect(childLeaseLock?.sql).toContain('"subtask"."leaseExpiresAt" > GREATEST($6::timestamptz, clock_timestamp())')
    expect(childLeaseLock?.sql).toContain('"subtask"."interruptRequestedAt" IS NULL')
    expect(childLeaseLock?.values).toEqual([test.lease.id, test.lease.sessionId, test.lease.turnId, test.lease.ownerId, test.lease.attemptCount, now, test.lease.userId])
    expect(test.lease.leaseExpiresAt.getTime()).toBeGreaterThan(now.getTime())
    expect(test.calls.some(call => call.sql.includes("'form_filled'") && call.sql.includes('INSERT INTO "application_task_events"'))).toBe(true)
    expect(test.calls.filter(call => call.sql.includes('INSERT INTO "agent_approvals"'))).toHaveLength(1)
    expect(test.turn.status).toBe("waiting_for_approval")

    const lostLease = fixture({ turnStatus: "queued", subtaskLive: false })
    lostLease.lease.leaseExpiresAt = new Date(now.getTime() + 60_000)
    await expect(completeApplicationFillForReview(lostLease.pool, { lease: lostLease.lease, now })).resolves.toEqual({ status: "stale" })
    expect(lostLease.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("does not write a task, artifact, approval, or wait when the lease attempt is stale", async () => {
    const test = fixture({ subtaskLive: false })
    const onStaleGate = vi.fn(() => { throw new Error("private diagnostic failure") })

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, onStaleGate })).resolves.toEqual({ status: "stale" })
    expect(onStaleGate).toHaveBeenCalledOnce()
    expect(onStaleGate).toHaveBeenCalledWith("child_lease_fence")
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("rejects an application task whose returned binding differs from the leased Turn", async () => {
    const test = fixture({ appTurnId: "foreign-turn" })
    const onStaleGate = vi.fn()

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, onStaleGate })).resolves.toEqual({ status: "stale" })
    expect(onStaleGate).toHaveBeenCalledOnce()
    expect(onStaleGate).toHaveBeenCalledWith("application_task_scope")
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it.each([
    ["lease_input_invalid", "lease"], ["session_scope", "session"],
  ] as const)("reports the fixed %s stale gate", async (expectedGate, failedGate) => {
    const test = failedGate === "session" ? fixture({ sessionStatus: "paused" }) : fixture()
    if (failedGate === "lease") test.lease.id = ""
    const onStaleGate = vi.fn()

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, onStaleGate })).resolves.toEqual({ status: "stale" })

    expect(onStaleGate).toHaveBeenCalledOnce()
    expect(onStaleGate).toHaveBeenCalledWith(expectedGate)
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it.each([
    ["turn_row_unavailable", undefined, true],
    ["turn_status_interrupted", "interrupted", false],
    ["turn_status_terminal", "completed", false],
    ["turn_status_terminal", "failed", false],
    ["turn_status_terminal", "cancelled", false],
    ["turn_status_other", "waiting_for_tool", false],
  ] as const)("reports the fixed %s Turn stale category", async (expectedGate, turnStatus, turnMissing) => {
    const test = fixture({ ...(turnStatus === undefined ? {} : { turnStatus }), ...(turnMissing ? { turnMissing: true } : {}) })
    const onStaleGate = vi.fn()

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, onStaleGate })).resolves.toEqual({ status: "stale" })

    expect(onStaleGate).toHaveBeenCalledOnce()
    expect(onStaleGate).toHaveBeenCalledWith(expectedGate)
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("checks the lease user against the owning session and Turn before locking its subtask", async () => {
    const test = fixture({ subtaskOwnerUserId: "user-a" })
    test.lease.userId = "user-b"
    const onStaleGate = vi.fn()

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease, onStaleGate })).resolves.toEqual({ status: "stale" })
    expect(onStaleGate).toHaveBeenCalledOnce()
    expect(onStaleGate).toHaveBeenCalledWith("child_lease_fence")

    const subtaskLock = test.calls.find(call => call.sql.includes('FROM "sub_agent_tasks"'))
    expect(subtaskLock?.sql).toContain('"session"."userId" = $7')
    expect(subtaskLock?.sql).toContain('"scopedTurn"."userId" = $7')
    expect(subtaskLock?.values?.[6]).toBe("user-b")
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("recovers idempotently when the exact approval is still pending", async () => {
    const test = fixture({
      turnStatus: "waiting_for_approval", appStatus: "waiting_for_authorization",
      appCheckpoint: "form_filled", completionApprovalStatus: "pending",
    })

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "completed" })

    const approvalLookup = test.calls.find(call => call.sql.includes('FROM "agent_approvals"'))
    expect(approvalLookup?.sql).toContain('"status" IN (\'pending\', \'approved\')')
    expect(approvalLookup?.values).toEqual(["application-fill:application-a:turn-a", "user-a"])
    expect(test.calls.some(call => call.sql.includes('FROM "agent_artifact"'))).toBe(true)
    expect(test.turn.status).toBe("waiting_for_approval")
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("recovers idempotently when the exact scoped approval was approved before subagent completion", async () => {
    const test = fixture({
      turnStatus: "waiting_for_approval", appStatus: "waiting_for_authorization",
      appCheckpoint: "form_filled", completionApprovalStatus: "approved",
    })

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "completed" })
    expect(test.calls.some(call => call.sql.includes('FROM "agent_artifact"'))).toBe(true)
    expect(test.calls.some(call => call.sql.includes('FROM "agent_approvals"'))).toBe(true)
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("recovers after approval queues submission only with the exact approved receipt", async () => {
    const test = fixture({ turnStatus: "waiting_for_approval", appStatus: "filling", appCheckpoint: "submission_authorized", completionApprovalStatus: "approved" })

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "completed" })
    expect(test.calls.some(call => call.sql.includes('FROM "agent_artifact"'))).toBe(true)
    expect(test.calls.some(call => call.sql.includes('FROM "agent_approvals"'))).toBe(true)
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it.each(["pending", "consumed"] as const)("rejects submission-queued recovery when approval is %s", async status => {
    const test = fixture({ turnStatus: "waiting_for_approval", appStatus: "filling", appCheckpoint: "submission_authorized", completionApprovalStatus: status })

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "conflict" })
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("recovers a failed queue handoff only as historical fill completion", async () => {
    const test = fixture({ turnStatus: "waiting_for_approval", appStatus: "waiting_for_authorization", appCheckpoint: "queue_retry", completionApprovalStatus: "approved" })

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "completed" })
    expect(test.calls.some(call => call.sql.includes('FROM "agent_artifact"'))).toBe(true)
    expect(test.calls.some(call => call.sql.includes('FROM "agent_approvals"'))).toBe(true)
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it.each(["pending", "consumed"] as const)("rejects queue-retry recovery when approval is %s", async status => {
    const test = fixture({ turnStatus: "waiting_for_approval", appStatus: "waiting_for_authorization", appCheckpoint: "queue_retry", completionApprovalStatus: status })

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "conflict" })
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it.each(["turn", "user", "session", "task", "legacy_child", "job", "scope", "payload", "consumed"] as const)(
    "rejects recovery when approval %s binding differs or was consumed", async mismatch => {
      const status = mismatch === "consumed" ? "consumed" : "approved"
      const test = fixture({
        turnStatus: "waiting_for_approval", appStatus: "waiting_for_authorization", appCheckpoint: "form_filled",
        completionApprovalStatus: status, approvalMismatch: mismatch,
      })

      await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "conflict" })
      expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
    },
  )

  it("rejects recovery when the immutable application artifact no longer matches the fill", async () => {
    const test = fixture({
      turnStatus: "waiting_for_approval", appStatus: "waiting_for_authorization", appCheckpoint: "form_filled",
      completionApprovalStatus: "approved", artifactMismatch: true,
    })

    await expect(completeApplicationFillForReview(test.pool, { lease: test.lease })).resolves.toEqual({ status: "conflict" })
    expect(test.calls.some(call => call.sql.includes('FROM "agent_approvals"'))).toBe(false)
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("durably records safe form-input labels and puts only the bound Turn into user wait", async () => {
    const test = fixture()

    await expect(persistApplicationFillWait(test.pool, {
      lease: test.lease, checkpoint: "form_answer_required", detail: "required_field",
      needs: {
        missing: [{ key: "form-answer-v2-" + "a".repeat(64), label: "Work authorisation contact candidate@example.test" }],
        sensitive: [{ key: "form-answer-v2-" + "b".repeat(64), label: "Salary" }],
      }, now: new Date("2026-10-15T12:00:00.000Z"),
    })).resolves.toEqual({ status: "waiting" })

    const event = test.calls.find(call => call.sql.includes('INSERT INTO "application_task_events"'))
    const appUpdate = test.calls.find(call => call.sql.startsWith('UPDATE "application_tasks"'))
    const turnWait = test.calls.find(call => call.sql.includes("UPDATE \"agent_turns\" SET \"status\" = 'waiting_for_user'"))
    const question = JSON.parse(String(appUpdate?.values?.[5])) as { waitId?: unknown; missing?: unknown; sensitive?: unknown }
    expect(event?.values?.[2]).toBe("form_answer_required")
    expect(String(event?.values?.[3])).toContain("missing required application information")
    expect(question).toMatchObject({ missing: [{ key: "form-answer-v2-" + "a".repeat(64), label: "Work authorisation contact [REDACTED_EMAIL]" }], sensitive: [{ key: "form-answer-v2-" + "b".repeat(64), label: "Salary" }] })
    expect(question.waitId).toMatch(/^[0-9a-f-]{36}$/i)
    expect(JSON.stringify(question)).not.toContain("candidate@example.test")
    expect(turnWait?.values).toEqual(["turn-a", "session-a", 4, expect.any(Date)])
    expect(test.calls.some(call => call.sql.includes('FROM "agent_turns"') && call.values?.[0] === "turn-a")).toBe(true)
    expect(test.calls.some(call => call.sql.includes("BEGIN"))).toBe(true)
  })

  it.each(["required_field", "captcha_required"] as const)("persists a %s user wait after the root Turn's dependency handoff", async detail => {
    const test = fixture({ turnStatus: "waiting_for_dependency" })

    await expect(persistApplicationFillWait(test.pool, {
      lease: test.lease, checkpoint: "form_answer_required", detail,
      ...(detail === "required_field" ? { needs: { missing: [{ key: "form-answer-v2-" + "c".repeat(64), label: "Work authorisation" }], sensitive: [] } } : {}),
    })).resolves.toEqual({ status: "waiting" })

    const turnWait = test.calls.find(call => call.sql.includes('UPDATE "agent_turns" SET "status" = \'waiting_for_user\''))
    expect(turnWait?.sql).toContain("'waiting_for_dependency'")
    expect(turnWait?.values).toEqual(["turn-a", "session-a", 4, expect.any(Date)])
    expect(test.turn.status).toBe("waiting_for_user")
    const event = test.calls.find(call => call.sql.includes('INSERT INTO "application_task_events"'))
    expect(JSON.parse(String(event?.values?.[4]))).toMatchObject({ reason: detail, turnId: "turn-a" })
  })

  it("leaves an existing form-answer wait unchanged on Worker recovery", async () => {
    const test = fixture({ appStatus: "waiting_for_user", appCheckpoint: "form_answer_required", turnStatus: "waiting_for_user" })

    await expect(persistApplicationFillWait(test.pool, {
      lease: test.lease, checkpoint: "form_answer_required", detail: "required_field",
    })).resolves.toEqual({ status: "waiting" })

    expect(test.calls.some(call => call.sql.startsWith('UPDATE "application_tasks"'))).toBe(false)
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "application_task_events"'))).toBe(false)
  })

  it("keeps a queued Turn stale for wait persistence without writing", async () => {
    const test = fixture({ turnStatus: "queued" })

    await expect(persistApplicationFillWait(test.pool, {
      lease: test.lease, checkpoint: "form_answer_required", detail: "required_field",
    })).resolves.toEqual({ status: "stale" })

    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("persists a browser-start uncertainty as a wait without creating another artifact or approval", async () => {
    const test = fixture()

    await expect(persistApplicationFillWait(test.pool, {
      lease: test.lease, checkpoint: "fill_outcome_uncertain", detail: "fill_outcome_uncertain", now: new Date("2026-10-15T12:00:00.000Z"),
    })).resolves.toEqual({ status: "waiting" })

    const update = test.calls.find(call => call.sql.startsWith('UPDATE "application_tasks"'))
    expect(update?.values?.[3]).toBe("fill_outcome_uncertain")
    expect(update?.values?.[4]).toBe("The browser stopped after starting the fill. This fill does not submit the application. Stop this Turn before requesting another fill attempt.")
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "agent_artifact"') || call.sql.includes('INSERT INTO "agent_approvals"'))).toBe(false)
  })

  it("fails only the exact queued fill on its final exhausted attempt", async () => {
    const test = fixture({ appCheckpoint: "taskgraph_fill_queued" })
    test.lease.attemptCount = test.lease.maxAttempts

    await expect(failApplicationFillBeforeBrowser(test.pool, { lease: test.lease })).resolves.toEqual({ status: "failed" })

    expect(test.task.status).toBe("failed")
    expect(test.task.checkpoint).toBe("fill_prestart_failed")
    const update = test.calls.find(call => call.sql.startsWith('UPDATE "application_tasks"'))
    expect(update?.sql).toContain('"status" = \'filling\' AND "checkpoint" = \'taskgraph_fill_queued\'')
    expect(update?.values).toEqual(["application-a", "user-a", "session-a", "Application fill could not start after the final retry attempt.", expect.any(Date)])
    const event = test.calls.find(call => call.sql.includes('INSERT INTO "application_task_events"'))
    expect(event?.sql).toContain("'fill_prestart_failed'")
    expect(event?.values?.[2]).toBe("Application fill could not start after the final retry attempt.")
    expect(JSON.parse(String(event?.values?.[3]))).toEqual({ turnId: "turn-a", attemptCount: 3, maxAttempts: 3 })
    expect(test.calls.some(call => call.sql.includes('UPDATE "agent_turns"') || call.sql.includes('UPDATE "agent_sessions"'))).toBe(false)
  })

  it("records a terminal pre-browser failure after the exact Turn hands off to its child", async () => {
    const test = fixture({ appCheckpoint: "taskgraph_fill_queued", turnStatus: "waiting_for_dependency" })
    test.lease.attemptCount = test.lease.maxAttempts

    await expect(failApplicationFillBeforeBrowser(test.pool, { lease: test.lease })).resolves.toEqual({ status: "failed" })
    expect(test.task.status).toBe("failed")
    expect(test.task.checkpoint).toBe("fill_prestart_failed")
    expect(test.calls.some(call => call.sql.includes('FROM "application_tasks"') && call.values?.slice(0, 3).join(",") === "turn-a,session-a,user-a")).toBe(true)
  })

  it("does not persist a pre-browser failure before the final attempt", async () => {
    const test = fixture({ appCheckpoint: "taskgraph_fill_queued" })

    await expect(failApplicationFillBeforeBrowser(test.pool, { lease: test.lease })).resolves.toEqual({ status: "conflict" })
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("does not rewrite a browser-active or uncertain fill as pre-browser failure", async () => {
    const browserActive = fixture({ appCheckpoint: "browser_active" })
    browserActive.lease.attemptCount = browserActive.lease.maxAttempts
    await expect(failApplicationFillBeforeBrowser(browserActive.pool, { lease: browserActive.lease })).resolves.toEqual({ status: "conflict" })
    expect(browserActive.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)

    const uncertain = fixture({ appStatus: "waiting_for_user", appCheckpoint: "fill_outcome_uncertain", turnStatus: "waiting_for_user" })
    uncertain.lease.attemptCount = uncertain.lease.maxAttempts
    await expect(failApplicationFillBeforeBrowser(uncertain.pool, { lease: uncertain.lease })).resolves.toEqual({ status: "conflict" })
    expect(uncertain.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it.each([
    { title: "a mismatched Turn binding", options: { appCheckpoint: "taskgraph_fill_queued", appTurnId: "foreign-turn" } },
    { title: "a lost child lease", options: { appCheckpoint: "taskgraph_fill_queued", subtaskLive: false } },
  ])("does not fail before browser start with $title", async ({ options }) => {
    const test = fixture(options)
    test.lease.attemptCount = test.lease.maxAttempts

    await expect(failApplicationFillBeforeBrowser(test.pool, { lease: test.lease })).resolves.toEqual({ status: "stale" })
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it.each(["taskgraph_fill_queued", "browser_active"] as const)("cancels %s only after a durable interrupt under the exact live owner and attempt", async appCheckpoint => {
    const test = fixture({ subtaskInterrupted: true, appCheckpoint })
    const controller = new AbortController(); controller.abort(); test.lease.signal = controller.signal

    await expect(acknowledgeApplicationFillCancellation(test.pool, { lease: test.lease, now: new Date("2026-10-15T12:00:00.000Z") }))
      .resolves.toEqual({ status: "cancelled" })

    const childLock = test.calls.find(call => call.sql.includes('FROM "sub_agent_tasks"'))
    expect(childLock?.sql).toContain('"leaseOwner" = $4')
    expect(childLock?.sql).toContain('"attemptCount" = $5')
    expect(childLock?.sql).toContain('"leaseExpiresAt" > GREATEST($6::timestamptz, clock_timestamp())')
    expect(childLock?.sql).toContain('"interruptRequestedAt" IS NOT NULL')
    expect(childLock?.values?.slice(0, 6)).toEqual(["filler-task", "session-a", "turn-a", "worker-a", 2, new Date("2026-10-15T12:00:00.000Z")])
    expect(test.task).toMatchObject({ status: "cancelled", checkpoint: "turn_stopped_before_submit" })
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "application_task_events"') && call.sql.includes("'fill_cancelled'"))).toBe(true)
    const update = test.calls.find(call => call.sql.startsWith('UPDATE "application_tasks"'))
    expect(update?.sql).toContain('"leaseExpiresAt" > clock_timestamp() AND "interruptRequestedAt" IS NOT NULL')
    expect(update?.values).toEqual(["application-a", "user-a", "session-a", "turn-a", expect.any(Date), "filler-task", "worker-a", 2])
    expect(test.calls.some(call => /^(INSERT|UPDATE)/.test(call.sql) && !call.sql.includes('"application_tasks"') && !call.sql.includes('"application_task_events"'))).toBe(false)
  })

  it("acknowledges an aborted session only with the exact durable filler interrupt", async () => {
    const test = fixture({ sessionStatus: "aborted", subtaskInterrupted: true, appCheckpoint: "browser_active" })
    const controller = new AbortController(); controller.abort(); test.lease.signal = controller.signal

    await expect(acknowledgeApplicationFillCancellation(test.pool, { lease: test.lease })).resolves.toEqual({ status: "cancelled" })
    expect(test.calls.find(call => call.sql.includes('FROM "agent_sessions"'))?.sql).toContain("'aborted'")
    expect(test.task).toMatchObject({ status: "cancelled", checkpoint: "turn_stopped_before_submit" })
  })

  it("does not project cancellation without a durable interrupt or after lease loss", async () => {
    for (const options of [{}, { sessionStatus: "aborted" }, { sessionStatus: "aborted", subtaskInterrupted: true, subtaskLive: false },
      { subtaskInterrupted: true, subtaskOwnerUserId: "user-b" }, { subtaskInterrupted: true, subtaskLive: false },
      { subtaskInterrupted: true, subtaskOwner: "worker-b" }, { subtaskInterrupted: true, subtaskAttempt: 1 }, { subtaskInterrupted: true, appTurnId: "foreign-turn" }]) {
      const test = fixture({ appCheckpoint: "browser_active", ...options })
      const controller = new AbortController(); controller.abort(); test.lease.signal = controller.signal
      await expect(acknowledgeApplicationFillCancellation(test.pool, { lease: test.lease })).resolves.toEqual({ status: "stale" })
      expect(test.calls.some(call => /^(INSERT|UPDATE)/.test(call.sql))).toBe(false)
    }
  })

  it("treats the exact prior cancellation projection idempotently", async () => {
    const test = fixture({ subtaskInterrupted: true, appStatus: "cancelled", appCheckpoint: "turn_stopped_before_submit" })
    const controller = new AbortController(); controller.abort(); test.lease.signal = controller.signal

    await expect(acknowledgeApplicationFillCancellation(test.pool, { lease: test.lease })).resolves.toEqual({ status: "cancelled" })
    expect(test.calls.some(call => /^(INSERT|UPDATE)/.test(call.sql))).toBe(false)
  })
})
