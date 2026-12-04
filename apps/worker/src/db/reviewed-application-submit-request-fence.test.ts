import { isDeepStrictEqual } from "node:util"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import {
  bindReviewedApplicationSubmissionMaterial,
  buildAgentSourceMaterialFenceKey,
  buildAgentSelectedJobMaterial,
  buildApplicationSubmissionManifest,
  hashAgentReceiptValue,
  hashApplicationSubmissionMaterial,
} from "@jobcopilot/shared"
import {
  APPLICATION_SUBMISSION_STOP_STAGES,
  type ApplicationSubmissionStopStage,
} from "@jobcopilot/shared/application-submission-stop-protocol"
import type { Pool, PoolClient } from "pg"
import { afterEach, describe, expect, it, vi } from "vitest"
import { protocolScope, type ApprovalScopeInput } from "../runtime/approval/types.js"
import { readSelectedJobReviewedArtifactWithClient, type SelectedJobReviewedArtifact } from "../runtime/selected-job-reviewed-artifact-read.js"
import { hashArtifactContent } from "../runtime/subagents/artifact-adapters.js"
const legacyMocks = vi.hoisted(() => ({
  enabled: false,
  withExactAttemptFence: vi.fn(),
  acquireSourceMaterialFence: vi.fn(),
  hasReviewedSubmissionEvidence: vi.fn(),
  readReviewedApplicationSubmitMaterial: vi.fn(),
}))
vi.mock("../queue/application-submit-fence.js", async () => {
  const actual = await vi.importActual<typeof import("../queue/application-submit-fence.js")>("../queue/application-submit-fence.js")
  return { ...actual, withExactAttemptFence: (...args: Parameters<typeof actual.withExactAttemptFence>) =>
    legacyMocks.enabled ? legacyMocks.withExactAttemptFence(...args) : actual.withExactAttemptFence(...args) }
})
vi.mock("./source-material-fence.js", async () => {
  const actual = await vi.importActual<typeof import("./source-material-fence.js")>("./source-material-fence.js")
  return { ...actual, acquireSourceMaterialFence: (...args: Parameters<typeof actual.acquireSourceMaterialFence>) =>
    legacyMocks.enabled ? legacyMocks.acquireSourceMaterialFence(...args) : actual.acquireSourceMaterialFence(...args) }
})
vi.mock("./reviewed-application-submit-material.js", async () => {
  const actual = await vi.importActual<typeof import("./reviewed-application-submit-material.js")>("./reviewed-application-submit-material.js")
  return { ...actual,
    hasReviewedSubmissionEvidence: (...args: Parameters<typeof actual.hasReviewedSubmissionEvidence>) =>
      legacyMocks.enabled ? legacyMocks.hasReviewedSubmissionEvidence(...args) : actual.hasReviewedSubmissionEvidence(...args),
    readReviewedApplicationSubmitMaterial: (...args: Parameters<typeof actual.readReviewedApplicationSubmitMaterial>) =>
      legacyMocks.enabled ? legacyMocks.readReviewedApplicationSubmitMaterial(...args) : actual.readReviewedApplicationSubmitMaterial(...args),
  }
})
const recordReviewedApplicationSubmitStop = vi.hoisted(() => vi.fn().mockResolvedValue(false))
vi.mock("./reviewed-application-submit-stop.js", () => ({ recordReviewedApplicationSubmitStop }))
import { withReviewedApplicationSubmitRequestFence } from "./reviewed-application-submit-request-fence.js"
import {
  inspectApplicationSubmitRequestFence,
  inspectApprovedReviewedSubmissionStart,
  type SubmissionRequestProof,
} from "./reviewed-application-submit-request-fence.js"

vi.mock("../runtime/selected-job-reviewed-artifact-read.js", () => ({ readSelectedJobReviewedArtifactWithClient: vi.fn() }))
afterEach(() => {
  legacyMocks.enabled = false
  vi.mocked(readSelectedJobReviewedArtifactWithClient).mockReset()
  recordReviewedApplicationSubmitStop.mockReset().mockResolvedValue(false)
})

const occurrence = {
  userId: "owner", sessionId: "session", jobId: "job", fillTurnId: "fill-turn",
  applicationTaskId: "application", approvalId: "receipt", workerTaskId: "worker-job", executionId: "execution",
}
const testJob = { id: occurrence.jobId, company: "Example Co", role: "Software Engineer", location: "Dublin", status: "saved",
  score: 8, url: "https://example.test/jobs/1", source: "greenhouse", salary: "EUR 70k", description: "Synthetic job description", keywords: "typescript" }
const testResume = { id: "resume", name: "Base resume", kind: "base", origin: "manual", isDefault: true,
  content: { summary: "Synthetic resume" }, createdAt: "2000-01-01T00:00:00.000Z", updatedAt: "2000-01-01T00:00:00.000Z" }
const testSourceDigest = buildAgentSelectedJobMaterial({ job: testJob, baseResume: testResume, personaFacts: [] }).preparation.sourceDigest
const source: SelectedJobReviewedArtifact = {
  jobId: occurrence.jobId, sourceTurnId: "source-turn", rootTaskId: "root", graphRevision: 7,
  writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "review-call", version: 3, artifactId: "draft",
  reviewHash: `sha256:${"a".repeat(64)}`, contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: testSourceDigest,
  content: "Authoritative private draft.\nSecond line.",
}
const { content, ...sourceProof } = source
const reviewedInput = { reviewedApplicationMaterialSource: {
  schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: source.sourceTurnId,
} }
const invalidInput = { reviewedApplicationMaterialSource: { ...reviewedInput.reviewedApplicationMaterialSource, extra: true } }
const changedInput = { reviewedApplicationMaterialSource: { ...reviewedInput.reviewedApplicationMaterialSource, sourceTurnId: "another-source" } }
const consumedTime = new Date("2000-01-01T00:02:00.000Z")

type Options = {
  checkpoint?: string
  hint?: unknown
  lockedInput?: unknown
  stopped?: boolean
  superseded?: boolean
  wrongWorker?: boolean
  attempt?: "wrong-receipt" | "wrong-hash" | "settled" | "missing" | "duplicate"
  foreignAttempt?: boolean
  approval?: "unconsumed" | "wrong-scope" | "wrong-tool" | "consumed-at-expiry"
    | "expired" | "wrong-payload"
  browser?: "absent" | "wrong-filler" | "expired-claim"
  artifact?: "legacy" | "tampered"
  sessionStatus?: string
  turnStatus?: string
  scopeTurnId?: string
  jobStatus?: string
  jobWorkflowState?: string
  stopStage?: ApplicationSubmissionStopStage
  foreignStart?: boolean
  queueIntent?: "missing" | "wrong" | "foreign" | "duplicate" | "extra" | "with_older_same_turn"
  staleAnswers?: boolean
  sourceDrift?: boolean
  marker?: "exact" | "duplicate" | "wrong-actor" | "wrong-key" | "wrong-execution"
}

async function fixture(options: Options = {}) {
  const { applicationTaskId, jobId, userId, sessionId, fillTurnId, approvalId, workerTaskId } = occurrence
  const payload = { applicationTaskId, jobId, resumeId: "resume", coverLetterId: null }
  const material = await bindReviewedApplicationSubmissionMaterial(payload, sourceProof)
  const answersHash = await hashAgentReceiptValue("answers", { eligible: "yes" })
  const materialHash = await hashApplicationSubmissionMaterial(material)
  const manifest = buildApplicationSubmissionManifest(material, answersHash)
  if (!materialHash || !manifest) throw new Error("Missing test material")
  const hash = hashArtifactContent(manifest)
  const approvalScope: ApprovalScopeInput = {
    userId, sessionId, jobId, turnId: fillTurnId, action: "submit_application",
    toolCallId: options.approval === "wrong-tool" ? "another-tool-call" : `application-submit:${applicationTaskId}`,
    resourceHash: hash.slice(7), materialHash, answersHash, revision: 3,
    expiresAt: options.approval === "expired" ? new Date("2000-01-01T00:00:30.000Z") : new Date("2099-01-01T00:00:00.000Z"),
  }
  const nonceHash = "d".repeat(64)
  const constraintHash = await hashApprovalScope(protocolScope(approvalScope, nonceHash))
  const scope = { ...occurrence, constraintHash, turnId: options.scopeTurnId ?? fillTurnId }
  const approval = {
    ...approvalScope, id: approvalId, scopeHash: constraintHash, nonceHash, title: "Submit", body: "Reviewed submission",
    taskId: options.approval === "wrong-scope" ? "other-task" : applicationTaskId, type: "submit_application",
    status: options.approval === "unconsumed" || options.approval === "expired" || options.approval === "wrong-payload" ? "approved" : "consumed",
    payload: options.approval === "wrong-payload" ? { ...payload, applicationTaskId: "other-task" } : payload,
    createdAt: new Date("2000-01-01T00:00:00Z"),
    decidedAt: new Date("2000-01-01T00:00:10Z"), consumedAt: options.approval === "unconsumed" || options.approval === "expired" || options.approval === "wrong-payload" ? null
      : options.approval === "consumed-at-expiry" ? approvalScope.expiresAt : consumedTime,
  }
  const task = {
    ...payload, id: applicationTaskId, userId, sessionId, fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId,
    status: "filling", checkpoint: options.checkpoint ?? "browser_active", workerTaskId: options.wrongWorker ? "old-job" : workerTaskId,
    confirmedAnswers: { eligible: options.staleAnswers ? "no" : "yes" },
  }
  const attempt = {
    id: "reserved-attempt", userId, jobId, constraintHash, receiptId: options.attempt === "wrong-receipt" ? "old-receipt" : approvalId,
    artifactHash: options.attempt === "wrong-hash" ? "f".repeat(64) : approvalScope.resourceHash,
    state: options.attempt === "settled" ? "submitted" : "reserved",
  }
  const start = {
    id: options.marker === "wrong-key" ? "evt_other" : `evt_${scope.executionId}`,
    actor: options.marker === "wrong-actor" ? "system" : "worker",
    data: { ...occurrence, constraintHash, executionId: options.marker === "wrong-execution" ? "other" : scope.executionId },
  }
  const browser = { actor: "worker", createdAt: new Date("2000-01-01T00:00:30.000Z"), data: {
    ...sourceProof, schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1",
    userId, sessionId, fillTurnId, applicationTaskId, fillerTaskId: options.browser === "wrong-filler" ? "wrong-filler" : "filler",
    attemptCount: 2, leaseOwner: "fill-worker",
    leaseExpiresAt: options.browser === "expired-claim" ? "2000-01-01T00:00:30.000Z" : "2000-01-01T00:01:00.000Z",
  } }
  const ref = `application-task:${applicationTaskId}`
  const artifact = {
    id: `application:${applicationTaskId}`, userId, jobId, artifactType: "application", lifecycle: "base",
    content: options.artifact === "legacy" ? buildApplicationSubmissionManifest(payload, answersHash)
      : options.artifact === "tampered" ? { ...manifest, answersHash: "e".repeat(64) } : manifest,
    hash, baseId: `application:${applicationTaskId}`, baseHash: hash, previousHash: null, version: 1,
    constraintHash: hashArtifactContent({ applicationTaskId, jobId }), provenanceRefs: [ref], evidenceRefs: [ref],
  }
  let markerReads = 0
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    const result = (rows: unknown[]) => ({ rows, rowCount: rows.length })
    if (sql.includes("pg_current_xact_id")) return result([{ transaction_id: "77" }])
    if (sql.startsWith('SELECT "input" FROM "agent_turns"')) {
      return result([{ input: markerReads++ === 0 ? options.hint ?? reviewedInput : options.lockedInput ?? options.hint ?? reviewedInput }])
    }
    if (sql.startsWith('SELECT "status" FROM "agent_sessions"')) return result([{ status: options.sessionStatus ?? "running" }])
    if (sql.startsWith('SELECT "status", "rootTaskId"')) return result([{
      status: options.turnStatus ?? "waiting_for_approval", rootTaskId: "root", leaseOwnerId: null,
      leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: 3, completedAt: new Date("2000-01-01T00:02:00.000Z"),
    }])
    if (sql.startsWith('SELECT "status" FROM "agent_turns"')) return result([{ status: options.turnStatus ?? "waiting_for_approval" }])
    if (sql.includes("'turn.completed', 'turn.failed', 'turn.interrupted'")) return result([{
      id: `turn:${fillTurnId}:event:turn-completed`, type: "turn.completed", actor: "orchestrator", taskId: "root", itemId: "final-item", correlationId: "final-step",
      idempotencyKey: `turn:${fillTurnId}:event:turn-completed`, payload: { turnId: fillTurnId, taskId: "root", finalItemId: "final-item",
        usage: { inputTokens: 10, outputTokens: 20, estimatedCostUsd: 0.01 } },
    }])
    if (sql.includes("turn.interrupted")) return result([{ stopped: !!options.stopped }])
    if (sql.includes('AS "hasRequest"')) return result([{ hasRequest: true, hasGoalRevision: false }])
    if (sql.includes('FROM "agent_approvals"')) return result([approval])
    if (sql.includes('FROM "agent_sessions"')) return result([{ id: sessionId }])
    if (sql.includes('FROM "sub_agent_tasks"')) return result([{ id: "filler", attemptCount: 2 }])
    if (sql.includes('FROM "agent_turns"')) return result([{ id: fillTurnId }])
    if (sql.includes('FROM "application_tasks"')) {
      return result(options.superseded ? [{ ...task, fillTurnId: "superseding-turn" }] : [task])
    }
    if (sql.includes('FROM "Job"')) return result([{ ...testJob, status: options.jobStatus ?? "saved",
      workflowState: options.jobWorkflowState ?? "submitting", createdAt: "2000-01-01T00:00:00.000Z", updatedAt: "2000-01-01T00:00:00.000Z" }])
    if (sql.includes('FROM "Resume"')) return result([testResume])
    if (sql.includes("FROM persona_facts")) return result([])
    if (sql.includes('FROM "submission_attempt"')) {
      if (sql.startsWith('SELECT "id" FROM "submission_attempt"')) {
        expect(args).toEqual([approvalId])
        return result(options.attempt === "missing" ? [] : [options.foreignAttempt ? { ...attempt, userId: "foreign-owner" } : attempt])
      }
      expect(args).toEqual([approvalId, userId, jobId])
      if (options.attempt === "missing") return result([])
      return result(options.attempt === "duplicate" ? [attempt, attempt] : [attempt])
    }
    if (sql.includes('AS "uniqueIntent"')) {
      const expected = JSON.parse(String(args[3])) as Record<string, unknown>
      const previousAttempt = { ...expected, approvalId: "previous-approval", receiptId: "previous-approval", workerTaskId: "previous-worker" }
      const candidates = options.queueIntent === "missing" ? []
        : options.queueIntent === "duplicate" ? [expected, expected]
          : options.queueIntent === "wrong" ? [{ ...expected, constraintHash: "f".repeat(64) }]
            : options.queueIntent === "extra" ? [{ ...expected, extra: "unexpected" }]
              : options.queueIntent === "with_older_same_turn" ? [expected, previousAttempt] : [expected]
      const actor = options.queueIntent === "foreign" ? "system" : "user"
      const relevant = candidates.filter(row => row.receiptId === args[1] || row.workerTaskId === args[2])
      const exact = candidates.filter(row => actor === "user" && isDeepStrictEqual(row, expected))
      return result([{ uniqueIntent: relevant.length === 1, exactIntent: exact.length === 1 }])
    }
    if (sql.includes('FROM "application_task_events"') && sql.includes('WHERE "id" = $1')) {
      return result(options.foreignStart ? [{ id: `evt_${scope.executionId}` }] : [])
    }
    if (sql.includes('FROM "application_task_events"') && sql.includes("ANY($1::text[])")) {
      const ids = args[0] as string[]
      const index = options.stopStage ? APPLICATION_SUBMISSION_STOP_STAGES.indexOf(options.stopStage) : -1
      return result(index < 0 ? [] : [{ id: ids[index] }])
    }
    if (sql.includes("submission_execution_started")) {
      expect(args.slice(0, 3)).toEqual([applicationTaskId, approvalId, `evt_${scope.executionId}`])
      expect(sql).toContain('"data"->>\'workerTaskId\' = $5')
      expect(args[4]).toBe(workerTaskId)
      if (!options.marker) return result([])
      const candidates = options.marker === "duplicate"
        ? [start, { ...start, id: "evt_extra", data: { ...start.data, approvalId: "other-receipt", executionId: "extra" } }]
        : [start]
      return result(candidates.map(({ id, actor, data }) => ({ id, actor, exact: isDeepStrictEqual(data, JSON.parse(String(args[3]))) })))
    }
    if (sql.includes("reviewed_application_fill_browser_started")) return result(options.browser === "absent" ? [] : [browser])
    if (sql.includes('FROM "agent_artifact"')) return result([artifact])
    if (sql.includes('FROM "agent_items"')) return result([{ id: "final-item", stepId: "final-step" }])
    throw new Error("Unexpected request fence query: " + sql)
  })
  const client = { query } as unknown as PoolClient
  const connect = vi.fn()
  const pool = { connect } as unknown as Pool
  vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(options.sourceDrift ? { ...source, sourceDigest: `sha256:${"f".repeat(64)}` } : source)
  return {
    query, client, connect, scope,
    expected: { kind: "reviewed", sourceTurnId: source.sourceTurnId, reservationId: attempt.id,
      artifactHash: approvalScope.resourceHash, consumedAt: consumedTime.toISOString() } as const,
    inspect: (marker?: SubmissionRequestProof) => inspectApplicationSubmitRequestFence(pool, client, scope,
      marker ? { kind: "boundary", marker } : { kind: "marker" }),
    inspectNormallyCompletedMarker: () => inspectApplicationSubmitRequestFence(pool, client, scope, { kind: "normal_completed_marker" }),
    inspectNormallyCompletedGrant: (marker: SubmissionRequestProof) => inspectApplicationSubmitRequestFence(pool, client, scope,
      { kind: "normal_completed_grant", marker }),
    observeApprovedReviewed: () => inspectApprovedReviewedSubmissionStart(pool, client, scope),
  }
}

describe("reviewed application submit request proof", () => {
  it("rejects a staged scope that is not the exact Fill Turn before reading its state", async () => {
    const request = await fixture({ scopeTurnId: "another-turn" })
    await expect(request.inspectNormallyCompletedMarker()).resolves.toEqual({ kind: "inactive" })
    expect(request.query).not.toHaveBeenCalled()
  })

  it("keeps completed Turns stopped by default and admits only the staged exact completed reviewed marker proof", async () => {
    const staged = await fixture({ sessionStatus: "completed", turnStatus: "completed" })
    await expect(staged.inspectNormallyCompletedMarker()).resolves.toEqual({ kind: "current", proof: staged.expected })
    expect(staged.query.mock.calls.some(([sql]) => sql.startsWith("INSERT"))).toBe(false)
    const calls = staged.query.mock.calls
    const sourceFence = calls.findIndex(([sql]) => sql.includes("pg_advisory_xact_lock"))
    const sessionLock = calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions" WHERE') && sql.includes("FOR UPDATE"))
    const turnLock = calls.findIndex(([sql]) => sql.includes('FROM "agent_turns" WHERE') && sql.includes("FOR UPDATE"))
    const fillerLock = calls.findIndex(([sql]) => sql.includes('FROM "sub_agent_tasks" AS filler') && sql.includes("FOR UPDATE"))
    const taskLock = calls.findIndex(([sql]) => sql.includes('FROM "application_tasks"') && sql.includes("FOR UPDATE"))
    const jobLock = calls.findIndex(([sql]) => sql.includes('FROM "Job"') && sql.includes("FOR UPDATE"))
    expect(sourceFence).toBeGreaterThanOrEqual(0)
    expect(sourceFence).toBeLessThan(sessionLock)
    expect(sessionLock).toBeLessThan(turnLock)
    expect(turnLock).toBeLessThan(fillerLock)
    expect(fillerLock).toBeLessThan(taskLock)
    expect(taskLock).toBeLessThan(jobLock)

    const ordinary = await fixture({ sessionStatus: "completed", turnStatus: "completed" })
    await expect(ordinary.inspect()).resolves.toEqual({ kind: "stopped" })
  })

  it("revalidates the completed reviewed request against the exact committed arm proof before grant", async () => {
    const request = await fixture({
      sessionStatus: "completed", turnStatus: "completed", checkpoint: "submission_request_started", marker: "exact",
    })
    await expect(request.inspectNormallyCompletedGrant(request.expected)).resolves.toEqual({ kind: "current", proof: request.expected })

    const noStart = await fixture({ sessionStatus: "completed", turnStatus: "completed", checkpoint: "submission_request_started" })
    await expect(noStart.inspectNormallyCompletedGrant(noStart.expected)).resolves.toEqual({ kind: "inactive" })

    const duplicateStart = await fixture({
      sessionStatus: "completed", turnStatus: "completed", checkpoint: "submission_request_started", marker: "duplicate",
    })
    await expect(duplicateStart.inspectNormallyCompletedGrant(duplicateStart.expected)).resolves.toEqual({ kind: "inactive" })
  })

  it.each([
    ["source Turn", { sourceTurnId: "foreign-source" }],
    ["reservation", { reservationId: "foreign-reservation" }],
    ["artifact hash", { artifactHash: "f".repeat(64) }],
    ["consumption time", { consumedAt: "2000-01-03T00:00:00.000Z" }],
  ])("rejects a completed grant marker with a different %s", async (_label, change) => {
    const request = await fixture({
      sessionStatus: "completed", turnStatus: "completed", checkpoint: "submission_request_started", marker: "exact",
    })
    await expect(request.inspectNormallyCompletedGrant({ ...request.expected, ...change })).resolves.toEqual({ kind: "inactive" })
  })

  it.each([
    ["unreserved approval", { approval: "unconsumed", attempt: "missing" }],
    ["missing attempt", { attempt: "missing" }],
    ["stale reviewed source", { sourceDrift: true }],
    ["existing request marker", { marker: "exact" }],
    ["prior protocol stage", { stopStage: "armed" }],
  ] satisfies Array<[string, Options]>)("declines the staged completed marker when %s", async (_label, options) => {
    const request = await fixture({ sessionStatus: "completed", turnStatus: "completed", ...options })
    await expect(request.inspectNormallyCompletedMarker()).resolves.not.toMatchObject({ kind: "current" })
  })

  it("classifies a claimed approved reviewed attempt before reservation without creating authority", async () => {
    const request = await fixture({ approval: "unconsumed", attempt: "missing" })
    const observation = await request.observeApprovedReviewed()
    expect(observation).toEqual({ kind: "approved_reviewed_unreserved" })
    expect(JSON.stringify(observation)).not.toContain(content)
    expect(readSelectedJobReviewedArtifactWithClient).toHaveBeenCalledWith(request.client, {
      userId: occurrence.userId, sessionId: occurrence.sessionId, jobId: occurrence.jobId, sourceTurnId: source.sourceTurnId,
    })
    expect(request.connect).not.toHaveBeenCalled()
    expect(request.query.mock.calls.some(([sql]) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(false)
    expect(request.query.mock.calls.some(([sql]) => /^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(sql))).toBe(false)
    const calls = request.query.mock.calls
    const sourceFence = calls.findIndex(([sql]) => sql.includes("pg_advisory_xact_lock"))
    const sessionLock = calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions" WHERE') && sql.includes("FOR UPDATE"))
    expect(sourceFence).toBeGreaterThanOrEqual(0)
    expect(sessionLock).toBeGreaterThan(sourceFence)
    const queuedRead = calls.find(([sql]) => sql.includes('AS "uniqueIntent"'))
    expect(queuedRead?.[0]).toContain('"data" = $4::jsonb')
    expect(queuedRead?.[0]).toContain('"data"->>\'receiptId\' = $2 OR "data"->>\'workerTaskId\' = $3')
    expect(queuedRead?.[0]).not.toContain('"data"->>\'fillTurnId\' =')
    expect(queuedRead?.[1]).toEqual([
      occurrence.applicationTaskId, occurrence.approvalId, occurrence.workerTaskId,
      JSON.stringify({ applicationTaskId: occurrence.applicationTaskId, userId: occurrence.userId, jobId: occurrence.jobId,
        sessionId: occurrence.sessionId, fillTurnId: occurrence.fillTurnId, approvalId: occurrence.approvalId,
        receiptId: occurrence.approvalId, constraintHash: request.scope.constraintHash, workerTaskId: occurrence.workerTaskId }),
    ])
  })

  it("admits the existing normal completion states only with an exact owned source", async () => {
    const request = await fixture({ approval: "unconsumed", attempt: "missing", sessionStatus: "completed", turnStatus: "completed" })
    await expect(request.observeApprovedReviewed()).resolves.toEqual({ kind: "approved_reviewed_unreserved" })
    const interrupted = await fixture({ approval: "unconsumed", attempt: "missing", turnStatus: "completed", stopped: true })
    await expect(interrupted.observeApprovedReviewed()).resolves.toBeNull()
  })

  it("ignores a prior same-turn queue record when a successor has a fresh approval and Worker task", async () => {
    const request = await fixture({ approval: "unconsumed", attempt: "missing", queueIntent: "with_older_same_turn" })
    await expect(request.observeApprovedReviewed()).resolves.toEqual({ kind: "approved_reviewed_unreserved" })
  })

  it.each([
    ["consumed receipt", { attempt: "missing" }],
    ["existing reserved attempt", { approval: "unconsumed" }],
    ["foreign reservation for the same receipt", { approval: "unconsumed", foreignAttempt: true }],
    ["wrong queued payload", { approval: "wrong-payload", attempt: "missing" }],
    ["missing durable queue intent", { approval: "unconsumed", attempt: "missing", queueIntent: "missing" }],
    ["foreign durable queue intent", { approval: "unconsumed", attempt: "missing", queueIntent: "foreign" }],
    ["mismatched durable queue intent", { approval: "unconsumed", attempt: "missing", queueIntent: "wrong" }],
    ["duplicate durable queue intents", { approval: "unconsumed", attempt: "missing", queueIntent: "duplicate" }],
    ["open-shaped durable queue intent", { approval: "unconsumed", attempt: "missing", queueIntent: "extra" }],
    ["wrong tool call", { approval: "wrong-tool", attempt: "missing" }],
    ["changed source after fence", { approval: "unconsumed", attempt: "missing", lockedInput: changedInput }],
    ["malformed selector", { approval: "unconsumed", attempt: "missing", hint: invalidInput }],
    ["missing selector", { approval: "unconsumed", attempt: "missing", hint: {} }],
    ["drifted reviewed proof", { approval: "unconsumed", attempt: "missing", sourceDrift: true }],
    ["missing browser start", { approval: "unconsumed", attempt: "missing", browser: "absent" }],
    ["misbound browser start", { approval: "unconsumed", attempt: "missing", browser: "wrong-filler" }],
    ["tampered material manifest", { approval: "unconsumed", attempt: "missing", artifact: "tampered" }],
    ["wrong Worker task", { approval: "unconsumed", attempt: "missing", wrongWorker: true }],
    ["wrong Task checkpoint", { approval: "unconsumed", attempt: "missing", checkpoint: "form_fill_complete" }],
    ["wrong Job state", { approval: "unconsumed", attempt: "missing", jobWorkflowState: "queued" }],
    ["failed Session", { approval: "unconsumed", attempt: "missing", sessionStatus: "failed" }],
    ["failed Turn", { approval: "unconsumed", attempt: "missing", turnStatus: "failed" }],
    ["interrupted Turn", { approval: "unconsumed", attempt: "missing", stopped: true }],
    ["foreign start marker id", { approval: "unconsumed", attempt: "missing", foreignStart: true }],
    ["existing start marker", { approval: "unconsumed", attempt: "missing", marker: "exact" }],
    ...APPLICATION_SUBMISSION_STOP_STAGES.map((stage): [string, Options] => [
      `existing ${stage} record`, { approval: "unconsumed", attempt: "missing", stopStage: stage },
    ]),
  ] satisfies Array<[string, Options]>)("declines pre-reservation observation on %s", async (_label, options) => {
    const request = await fixture(options)
    await expect(request.observeApprovedReviewed()).resolves.toBeNull()
  })

  it("rejects a foreign approval scope and does not resolve source material", async () => {
    const request = await fixture({ approval: "wrong-scope", attempt: "missing" })
    await expect(request.observeApprovedReviewed()).rejects.toMatchObject({ code: "approval_scope_mismatch" })
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
  })

  it("rejects an expired approved receipt before reading reviewed source", async () => {
    const request = await fixture({ approval: "expired", attempt: "missing" })
    await expect(request.observeApprovedReviewed()).rejects.toMatchObject({ code: "approval_expired" })
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
  })

  it("uses the owner material fence ahead of the same native locks on both transactions, returning no private text", async () => {
    const marker = await fixture()
    const first = await marker.inspect()
    expect(first).toEqual({ kind: "current", proof: marker.expected })
    if (first.kind !== "current") throw new Error("Marker proof unavailable")
    const boundary = await fixture({ checkpoint: "submission_request_started", marker: "exact" })
    expect(await boundary.inspect(first.proof)).toEqual(first)
    expect(JSON.stringify(first)).not.toContain(content)

    for (const phase of [marker, boundary]) {
      const calls = phase.query.mock.calls
      const orderedQueries = [
        'SELECT "input" FROM "agent_turns"', "pg_advisory_xact_lock", 'FROM "agent_sessions" WHERE',
        'FROM "agent_turns" WHERE', '"sub_agent_tasks" AS filler', 'FROM "application_tasks" WHERE', 'FROM "Job" WHERE',
        'FROM "submission_attempt" WHERE', 'FROM "agent_approvals" WHERE', "submission_execution_started",
      ]
      let next = 0
      for (const statement of orderedQueries) {
        const index = calls.findIndex(([sql], index) => index >= next && sql.includes(statement))
        expect(index, statement).toBeGreaterThanOrEqual(next)
        next = index + 1
      }
      expect(phase.query).toHaveBeenCalledWith(expect.stringContaining("pg_advisory_xact_lock"), [buildAgentSourceMaterialFenceKey(occurrence.userId)])
      expect(readSelectedJobReviewedArtifactWithClient).toHaveBeenCalledWith(phase.client, {
        userId: occurrence.userId, sessionId: occurrence.sessionId, jobId: occurrence.jobId, sourceTurnId: source.sourceTurnId,
      })
      expect(phase.connect).not.toHaveBeenCalled()
    }
  })

  it.each([
    ["changed source while acquiring the lock", { lockedInput: changedInput }],
    ["malformed marker", { hint: invalidInput }],
    ["lost source proof", { sourceDrift: true }],
    ["changed confirmed answers", { staleAnswers: true }],
    ["tampered v2 manifest", { artifact: "tampered" }],
    ["unrelated browser-start binding", { browser: "wrong-filler" }],
    ["browser-start on an expired lease", { browser: "expired-claim" }],
    ["non-owned worker occurrence", { wrongWorker: true }],
    ["non-current checkpoint", { checkpoint: "form_fill_complete" }],
    ["unconsumed approval", { approval: "unconsumed" }],
    ["different tool call", { approval: "wrong-tool" }],
    ["consumption at expiry", { approval: "consumed-at-expiry" }],
    ["missing attempt", { attempt: "missing" }],
    ["duplicate attempt", { attempt: "duplicate" }],
    ["incorrect receipt binding", { attempt: "wrong-receipt" }],
    ["different reserved artifact", { attempt: "wrong-hash" }],
    ["already settled attempt", { attempt: "settled" }],
    ["existing marker", { marker: "exact" }],
  ] satisfies Array<[string, Options]>)("declines the marker on %s", async (_label, options) => {
    const request = await fixture(options)
    await expect(request.inspect()).resolves.toEqual({ kind: "inactive" })
  })

  it("rejects a signed approval row pointing at another application in the completed-Turn gate", async () => {
    const request = await fixture({ approval: "wrong-scope", sessionStatus: "completed", turnStatus: "completed" })
    await expect(request.inspectNormallyCompletedMarker()).rejects.toMatchObject({ code: "approval_scope_mismatch" })
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
  })

  it.each([
    ["wrong actor", { marker: "wrong-actor" }],
    ["wrong event key", { marker: "wrong-key" }],
    ["wrong execution", { marker: "wrong-execution" }],
    ["duplicate event for the same Worker job", { marker: "duplicate" }],
    ["missing event", {}],
    ["changed persisted source", { hint: changedInput, marker: "exact" }],
    ["removed source marker", { hint: {}, marker: "exact" }],
    ["changed current material", { sourceDrift: true, marker: "exact" }],
    ["changed confirmed answers", { staleAnswers: true, marker: "exact" }],
    ["superseded attempt", { superseded: true, marker: "exact" }],
  ] satisfies Array<[string, Options]>)("declines release on %s after the marker", async (_label, options) => {
    const request = await fixture({ checkpoint: "submission_request_started", ...options })
    await expect(request.inspect(request.expected)).resolves.toEqual({ kind: "inactive" })
  })

  it.each([
    ["reservation", { reservationId: "old-attempt" }],
    ["consumption", { consumedAt: "2000-01-01T00:02:01.000Z" }],
  ] as const)("rejects a replacement %s after the marker", async (_label, previous) => {
    const request = await fixture({ checkpoint: "submission_request_started", marker: "exact" })
    await expect(request.inspect({ ...request.expected, ...previous })).resolves.toEqual({ kind: "inactive" })
  })

  it("keeps an unproven post-marker Stop conservative after rechecking current material", async () => {
    const request = await fixture({ stopped: true, sourceDrift: true, checkpoint: "submission_request_started", marker: "exact" })
    await expect(request.inspect(request.expected)).resolves.toEqual({ kind: "reviewed_stop_unproven" })
    expect(readSelectedJobReviewedArtifactWithClient).toHaveBeenCalledOnce()
    expect(recordReviewedApplicationSubmitStop).not.toHaveBeenCalled()
  })

  it("records the distinct stop result only after the exact reviewed proof remains current", async () => {
    const request = await fixture({ stopped: true, checkpoint: "submission_request_started", marker: "exact" })
    recordReviewedApplicationSubmitStop.mockResolvedValueOnce(true)
    await expect(request.inspect(request.expected)).resolves.toEqual({ kind: "stopped_before_release" })
    expect(recordReviewedApplicationSubmitStop).toHaveBeenCalledWith(request.client, request.scope, request.expected.sourceTurnId)
  })

  it("keeps ordinary unmarked legacy Stop behavior separate from the reviewed boundary", async () => {
    const request = await fixture({ stopped: true, hint: {}, artifact: "legacy", browser: "absent",
      checkpoint: "submission_request_started", marker: "exact" })
    await expect(request.inspect({ kind: "legacy" })).resolves.toEqual({ kind: "stopped" })
    expect(recordReviewedApplicationSubmitStop).not.toHaveBeenCalled()
  })

  it.each([
    ["only the v2 manifest", { browser: "absent" }],
    ["only the private browser-start event", { artifact: "legacy" }],
  ] satisfies Array<[string, Options]>)("denies a missing marker with %s", async (_label, evidence) => {
    const request = await fixture({ hint: {}, ...evidence })
    await expect(request.inspect()).resolves.toEqual({ kind: "inactive" })
  })

  it("keeps unmarked v1 requests on the native fence", async () => {
    const request = await fixture({ hint: {}, artifact: "legacy", browser: "absent" })
    await expect(request.inspect()).resolves.toEqual({ kind: "current", proof: { kind: "legacy" } })
    const sourceFence = request.query.mock.calls.findIndex(([sql]) => sql.includes("pg_advisory_xact_lock"))
    const sessionLock = request.query.mock.calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions" WHERE') && sql.includes("FOR UPDATE"))
    expect(sourceFence).toBeGreaterThanOrEqual(0)
    expect(sourceFence).toBeLessThan(sessionLock)
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
  })
})


{
const mocks = legacyMocks
const scope = {
  userId: "user_1", sessionId: "session_1", turnId: "turn_1", fillTurnId: "turn_1", applicationTaskId: "task_1",
  jobId: "job_1", approvalId: "approval_1", constraintHash: "b".repeat(64), workerTaskId: "worker_1", executionId: "execution_1",
}
const source = (sourceTurnId = "source-turn-1") => ({
  reviewedApplicationMaterialSource: { schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId },
})
const resourceHash = "a".repeat(64), materialHash = "c".repeat(64), answersHash = "d".repeat(64)
const approval = {
  userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId, taskId: scope.applicationTaskId, jobId: scope.jobId,
  toolCallId: `application-submit:${scope.applicationTaskId}`, type: "submit_application", status: "consumed",
  payload: { applicationTaskId: scope.applicationTaskId, coverLetterId: null, jobId: scope.jobId, resumeId: "resume_1" },
  resourceHash, materialHash, answersHash, scopeHash: scope.constraintHash,
  expiresAt: new Date("2026-12-01T00:00:00.000Z"), decidedAt: new Date("2026-11-20T00:00:00.000Z"),
  consumedAt: new Date("2026-11-20T00:01:00.000Z"),
}
const attempt = { id: "reservation_1", userId: scope.userId, jobId: scope.jobId, receiptId: scope.approvalId, constraintHash: scope.constraintHash, artifactHash: resourceHash, state: "reserved" }
const startEvent = {
  approvalId: scope.approvalId, applicationTaskId: scope.applicationTaskId, constraintHash: scope.constraintHash,
  executionId: scope.executionId, fillTurnId: scope.fillTurnId, jobId: scope.jobId, sessionId: scope.sessionId,
  userId: scope.userId, workerTaskId: scope.workerTaskId,
}

function fixture(options: {
  phase?: "marker" | "boundary"; inputs?: unknown[]; taskCheckpoint?: string; taskWorkerTaskId?: string | null; attempt?: typeof attempt | null;
  attempts?: typeof attempt[]; approval?: typeof approval | null; approvals?: typeof approval[]; event?: unknown; events?: unknown[];
} = {}) {
  const phase = options.phase ?? "marker", inputs = options.inputs ?? [source(), source()]
  const boundaryEvent = options.event === undefined ? (phase === "marker" ? null : startEvent) : options.event
  const boundaryEvents = options.events ?? (boundaryEvent ? [boundaryEvent] : [])
  const calls: Array<{ sql: string; values?: unknown[] }> = []
  let sourceReads = 0
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values })
    if (sql.includes('SELECT "input" FROM "agent_turns"')) {
      const input = inputs[Math.min(sourceReads++, inputs.length - 1)]
      return { rows: [{ input }], rowCount: 1 }
    }
    if (sql.includes('FROM "application_tasks"')) return { rows: [{ status: "filling", checkpoint: options.taskCheckpoint ?? (phase === "marker" ? "browser_active" : "submission_request_started"), workerTaskId: options.taskWorkerTaskId ?? scope.workerTaskId }], rowCount: 1 }
    if (sql.includes('FROM "submission_attempt"')) {
      const rows = options.attempts ?? (options.attempt === null ? [] : [options.attempt ?? attempt])
      return { rows: rows.slice(0, 2), rowCount: Math.min(rows.length, 2) }
    }
    if (sql.includes('FROM "agent_approvals"')) {
      const rows = options.approvals ?? (options.approval === null ? [] : [options.approval ?? approval])
      return { rows: rows.slice(0, 2), rowCount: Math.min(rows.length, 2) }
    }
    if (sql.includes('FROM "application_task_events"')) {
      if (sql.includes("submission_execution_started")) {
        const relevant = boundaryEvents.filter(event => {
          const value = event as Record<string, unknown>
          return value.approvalId === values?.[1] || value.workerTaskId === values?.[4]
        })
        return { rows: relevant.slice(0, 2).map(data => ({ id: `evt_${scope.executionId}`, actor: "worker",
          exact: isDeepStrictEqual(data, JSON.parse(String(values?.[3]))) })), rowCount: Math.min(relevant.length, 2) }
      }
      const events = boundaryEvents.filter(event => !sql.includes("data\"->>'approvalId'") || (event as Record<string, unknown>).approvalId === values?.[1])
      return { rows: events.slice(0, 2).map(data => ({ data })), rowCount: Math.min(events.length, 2) }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
  const client = { query } as never
  return { client, calls }
}

function resetMocks() {
  legacyMocks.enabled = true
  mocks.withExactAttemptFence.mockReset().mockImplementation(async (_client: unknown, _scope: unknown, work: () => Promise<unknown>) => ({
    kind: "current", value: await work(),
  }))
  mocks.acquireSourceMaterialFence.mockReset().mockResolvedValue(undefined)
  mocks.hasReviewedSubmissionEvidence.mockReset().mockResolvedValue(false)
  mocks.readReviewedApplicationSubmitMaterial.mockReset().mockResolvedValue({ artifactHash: resourceHash })
}

describe("reviewed application submit request source fence", () => {
  it("locks source material before exact attempt rows and validates the consumed receipt and live reviewed proof", async () => {
    resetMocks()
    const { client, calls } = fixture()

    await expect(withReviewedApplicationSubmitRequestFence(client, scope, "marker", undefined, async sourceTurnId => sourceTurnId)).resolves.toEqual({
      kind: "current", value: "source-turn-1", sourceTurnId: "source-turn-1",
    })

    expect(mocks.acquireSourceMaterialFence).toHaveBeenCalledWith(client, [scope.userId])
    expect(mocks.acquireSourceMaterialFence.mock.invocationCallOrder[0]).toBeLessThan(mocks.withExactAttemptFence.mock.invocationCallOrder[0]!)
    expect(mocks.readReviewedApplicationSubmitMaterial).toHaveBeenCalledWith({
      client, identity: scope, sourceTurnId: "source-turn-1",
      approval: { resourceHash, materialHash, answersHash, payload: approval.payload }, currentSource: true,
    })
    expect(calls.find(call => call.sql.includes('FROM "submission_attempt"'))?.sql).toContain("FOR UPDATE")
    expect(calls.find(call => call.sql.includes('FROM "agent_approvals"'))?.sql).toContain("FOR UPDATE")
  })

  it("reacquires the source fence before exact locks at the paused request boundary", async () => {
    resetMocks()
    const { client } = fixture({ phase: "boundary" })

    await expect(withReviewedApplicationSubmitRequestFence(client, scope, "boundary", "source-turn-1", async sourceTurnId => sourceTurnId))
      .resolves.toEqual({ kind: "current", value: "source-turn-1", sourceTurnId: "source-turn-1" })

    expect(mocks.acquireSourceMaterialFence).toHaveBeenCalledWith(client, [scope.userId])
    expect(mocks.acquireSourceMaterialFence.mock.invocationCallOrder[0]).toBeLessThan(mocks.withExactAttemptFence.mock.invocationCallOrder[0]!)
    expect(mocks.readReviewedApplicationSubmitMaterial).toHaveBeenCalledWith(expect.objectContaining({ currentSource: true, sourceTurnId: "source-turn-1" }))
  })

  it("retains the valid legacy path when no reviewed selector exists", async () => {
    resetMocks()
    const { client } = fixture({ inputs: [{}, {}] })

    await expect(withReviewedApplicationSubmitRequestFence(client, scope, "marker", undefined, async sourceTurnId => sourceTurnId ?? "legacy"))
      .resolves.toEqual({ kind: "current", value: "legacy", sourceTurnId: null })

    expect(mocks.acquireSourceMaterialFence).toHaveBeenCalledWith(client, [scope.userId])
    expect(mocks.hasReviewedSubmissionEvidence).toHaveBeenCalledWith(client, scope)
    expect(mocks.readReviewedApplicationSubmitMaterial).not.toHaveBeenCalled()
  })

  it("does not downgrade a missing selector when exact reviewed material evidence remains", async () => {
    resetMocks()
    mocks.hasReviewedSubmissionEvidence.mockResolvedValueOnce(true)
    const { client } = fixture({ inputs: [{}, {}] })

    await expect(withReviewedApplicationSubmitRequestFence(client, scope, "marker", undefined, async () => "sent"))
      .resolves.toEqual({ kind: "invalid" })

    expect(mocks.acquireSourceMaterialFence).toHaveBeenCalledWith(client, [scope.userId])
    expect(mocks.hasReviewedSubmissionEvidence).toHaveBeenCalledWith(client, scope)
    expect(mocks.readReviewedApplicationSubmitMaterial).not.toHaveBeenCalled()
  })

  it("passes the exact immutable approval payload to the current proof reader without persisting returned content", async () => {
    resetMocks()
    const privateContent = "PRIVATE_REVIEWED_CONTENT"
    mocks.readReviewedApplicationSubmitMaterial.mockResolvedValueOnce({ artifactHash: resourceHash, reviewedCoverLetter: privateContent })
    const { client, calls } = fixture()

    await expect(withReviewedApplicationSubmitRequestFence(client, scope, "marker", undefined, async () => "marked"))
      .resolves.toMatchObject({ kind: "current", value: "marked" })

    expect(mocks.readReviewedApplicationSubmitMaterial).toHaveBeenCalledWith(expect.objectContaining({
      approval: { resourceHash, materialHash, answersHash, payload: approval.payload }, currentSource: true,
    }))
    expect(JSON.stringify(calls)).not.toContain(privateContent)
  })

  it("rejects a changed or removed selector rather than downgrading the reviewed request", async () => {
    resetMocks()
    const changed = fixture({ inputs: [source("source-turn-1"), source("source-turn-2")] })
    await expect(withReviewedApplicationSubmitRequestFence(changed.client, scope, "marker", undefined, async () => "sent"))
      .resolves.toEqual({ kind: "invalid" })
    expect(mocks.readReviewedApplicationSubmitMaterial).not.toHaveBeenCalled()

    resetMocks()
    const missingAtBoundary = fixture({ phase: "boundary", inputs: [{}, {}] })
    await expect(withReviewedApplicationSubmitRequestFence(missingAtBoundary.client, scope, "boundary", "source-turn-1", async () => "sent"))
      .resolves.toEqual({ kind: "invalid" })
    expect(mocks.acquireSourceMaterialFence).toHaveBeenCalledWith(missingAtBoundary.client, [scope.userId])
    expect(mocks.readReviewedApplicationSubmitMaterial).not.toHaveBeenCalled()

    resetMocks()
    mocks.withExactAttemptFence.mockResolvedValueOnce({ kind: "superseded" })
    const removedBeforeLock = fixture({ phase: "boundary", inputs: [{}, {}] })
    await expect(withReviewedApplicationSubmitRequestFence(removedBeforeLock.client, scope, "boundary", "source-turn-1", async () => "sent"))
      .resolves.toEqual({ kind: "invalid" })
  })

  it.each([
    ["wrong task checkpoint", { taskCheckpoint: "submission_uncertain" }, "marker" as const],
    ["current Worker task changed", { taskWorkerTaskId: "other-worker" }, "marker" as const],
    ["request boundary Worker task changed", { taskWorkerTaskId: "other-worker" }, "boundary" as const],
    ["missing reserved attempt", { attempt: null }, "marker" as const],
    ["duplicate reserved attempts", { attempts: [attempt, attempt] }, "marker" as const],
    ["reserved attempt belongs to another user", { attempt: { ...attempt, userId: "other-user" } }, "marker" as const],
    ["reserved attempt belongs to another job", { attempt: { ...attempt, jobId: "other-job" } }, "marker" as const],
    ["reserved attempt has another constraint", { attempt: { ...attempt, constraintHash: "e".repeat(64) } }, "marker" as const],
    ["reservation is not live", { attempt: { ...attempt, state: "released" } }, "marker" as const],
    ["attempt artifact differs from the consumed approval", { attempt: { ...attempt, artifactHash: "e".repeat(64) } }, "marker" as const],
    ["approval was not consumed", { approval: { ...approval, status: "approved" } }, "marker" as const],
    ["approval belongs to another owner", { approval: { ...approval, userId: "other-user" } }, "marker" as const],
    ["approval binds another job in its payload", { approval: { ...approval, payload: { ...approval.payload, jobId: "other-job" } } }, "marker" as const],
    ["duplicate consumed approvals", { approvals: [approval, approval] }, "marker" as const],
    ["boundary event names another worker task", { event: { ...startEvent, workerTaskId: "other-worker" } }, "boundary" as const],
    ["duplicate boundary start events", { events: [startEvent, startEvent] }, "boundary" as const],
  ])("rejects %s", async (_name, overrides, phase) => {
    resetMocks()
    const test = fixture({ ...overrides, phase })
    await expect(withReviewedApplicationSubmitRequestFence(
      test.client, scope, phase, phase === "boundary" ? "source-turn-1" : undefined, async () => "sent",
    )).resolves.toEqual({ kind: "invalid" })
    expect(mocks.readReviewedApplicationSubmitMaterial).not.toHaveBeenCalled()
  })

  it("rejects a live material proof mismatch or selector change at the request boundary", async () => {
    resetMocks()
    mocks.readReviewedApplicationSubmitMaterial.mockResolvedValueOnce(null)
    const invalidProof = fixture({ phase: "boundary" })
    await expect(withReviewedApplicationSubmitRequestFence(invalidProof.client, scope, "boundary", "source-turn-1", async () => "sent"))
      .resolves.toEqual({ kind: "invalid" })

    resetMocks()
    const changed = fixture({ phase: "boundary", inputs: [source("source-turn-1"), source("source-turn-2")] })
    await expect(withReviewedApplicationSubmitRequestFence(changed.client, scope, "boundary", "source-turn-1", async () => "sent"))
      .resolves.toEqual({ kind: "invalid" })
  })

  it("rejects proof drift before the marker and between marker and request boundary", async () => {
    resetMocks()
    mocks.readReviewedApplicationSubmitMaterial.mockResolvedValueOnce(null)
    const beforeMarker = fixture({ phase: "marker" })
    await expect(withReviewedApplicationSubmitRequestFence(beforeMarker.client, scope, "marker", undefined, async () => "sent"))
      .resolves.toEqual({ kind: "invalid" })

    resetMocks()
    mocks.readReviewedApplicationSubmitMaterial.mockResolvedValueOnce(null)
    const beforeRequest = fixture({ phase: "boundary" })
    await expect(withReviewedApplicationSubmitRequestFence(beforeRequest.client, scope, "boundary", "source-turn-1", async () => "sent"))
      .resolves.toEqual({ kind: "invalid" })
  })

  it("ignores start history belonging to another consumed approval", async () => {
    resetMocks()
    const test = fixture({ event: { ...startEvent, approvalId: "prior-approval", workerTaskId: "previous-worker" } })

    await expect(withReviewedApplicationSubmitRequestFence(test.client, scope, "marker", undefined, async sourceTurnId => sourceTurnId))
      .resolves.toEqual({ kind: "current", value: "source-turn-1", sourceTurnId: "source-turn-1" })

    const starts = test.calls.find(call => call.sql.includes('FROM "application_task_events"'))
    expect(starts?.sql).toContain('"data"->>\'approvalId\' = $2 OR "id" = $3')
    expect(starts?.values?.slice(0, 3)).toEqual([scope.applicationTaskId, scope.approvalId, `evt_${scope.executionId}`])
  })
})
}
