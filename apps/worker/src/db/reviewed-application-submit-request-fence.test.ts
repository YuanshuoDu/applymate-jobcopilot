import { isDeepStrictEqual } from "node:util"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import {
  bindReviewedApplicationSubmissionMaterial,
  buildAgentSourceMaterialFenceKey,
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
const persistReviewedSubmissionStopBeforeRelease = vi.hoisted(() => vi.fn().mockResolvedValue(false))
vi.mock("./reviewed-application-submit-stop.js", () => ({ persistReviewedSubmissionStopBeforeRelease }))
import {
  inspectApplicationSubmitRequestFence,
  inspectApprovedReviewedSubmissionStart,
  type ApplicationSubmitFenceDiagnostic,
  type ApplicationSubmitFenceDiagnosticCapture,
  type SubmissionRequestProof,
} from "./reviewed-application-submit-request-fence.js"

vi.mock("../runtime/selected-job-reviewed-artifact-read.js", () => ({ readSelectedJobReviewedArtifactWithClient: vi.fn() }))
afterEach(() => {
  vi.mocked(readSelectedJobReviewedArtifactWithClient).mockReset()
  persistReviewedSubmissionStopBeforeRelease.mockReset().mockResolvedValue(false)
})

const occurrence = {
  userId: "owner", sessionId: "session", jobId: "job", fillTurnId: "fill-turn",
  applicationTaskId: "application", approvalId: "receipt", workerTaskId: "worker-job", executionId: "execution",
}
const source: SelectedJobReviewedArtifact = {
  jobId: occurrence.jobId, sourceTurnId: "source-turn", rootTaskId: "root", graphRevision: 7,
  writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "review-call", version: 3, artifactId: "draft",
  reviewHash: `sha256:${"a".repeat(64)}`, contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: `sha256:${"c".repeat(64)}`,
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
  attempt?: "wrong-receipt" | "wrong-hash" | "wrong-constraint" | "missing-id" | "settled" | "missing" | "duplicate"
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
    id: options.attempt === "missing-id" ? "" : "reserved-attempt", userId, jobId,
    constraintHash: options.attempt === "wrong-constraint" ? "f".repeat(64) : constraintHash,
    receiptId: options.attempt === "wrong-receipt" ? "old-receipt" : approvalId,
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
    content: options.artifact === "legacy" ? { schemaVersion: "agent-harness.application-submission.v1" }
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
    if (sql.includes('FROM "Job"')) return result([{ id: jobId, status: options.jobStatus ?? "saved",
      workflowState: options.jobWorkflowState ?? "submitting" }])
    if (sql.includes('FROM "submission_attempt"')) {
      const currentAttempt = options.foreignAttempt ? { ...attempt, userId: "foreign-owner" } : attempt
      if (sql.startsWith('SELECT "id" FROM "submission_attempt"')) {
        expect(args).toEqual([approvalId])
        return result(options.attempt === "missing" ? [] : [currentAttempt])
      }
      expect(args).toEqual([approvalId, userId, jobId])
      if (options.attempt === "missing") return result([])
      return result(options.attempt === "duplicate" ? [currentAttempt, currentAttempt] : [currentAttempt])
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
    inspect: (marker?: SubmissionRequestProof, diagnosticCapture?: ApplicationSubmitFenceDiagnosticCapture) => inspectApplicationSubmitRequestFence(
      pool, client, scope, marker ? { kind: "boundary", marker } : { kind: "marker" }, diagnosticCapture,
    ),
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

  const fenceRejections = [
    { label: "scope", options: { scopeTurnId: "another-turn" }, rejection: "scope_mismatch" },
    { label: "selection", options: { lockedInput: changedInput }, rejection: "selection_mismatch" },
    { label: "task state", options: { checkpoint: "form_fill_complete" }, rejection: "task_state_mismatch" },
    { label: "missing reservation", options: { attempt: "missing" }, rejection: "attempt_missing" },
    { label: "ambiguous reservations", options: { attempt: "duplicate" }, rejection: "attempt_ambiguous" },
    { label: "reservation identity", options: { attempt: "wrong-receipt" }, rejection: "attempt_identity_mismatch" },
    { label: "missing reservation id", options: { attempt: "missing-id" }, rejection: "attempt_identity_mismatch" },
    { label: "foreign reservation owner", options: { foreignAttempt: true }, rejection: "attempt_identity_mismatch" },
    { label: "reservation constraint", options: { attempt: "wrong-constraint" }, rejection: "attempt_constraint_mismatch" },
    { label: "reservation state", options: { attempt: "settled" }, rejection: "attempt_state_mismatch" },
    { label: "reservation artifact", options: { attempt: "wrong-hash" }, rejection: "attempt_artifact_mismatch" },
    { label: "approval time", options: { approval: "consumed-at-expiry" }, rejection: "approval_mismatch" },
    { label: "start marker", options: { marker: "exact" }, rejection: "start_marker_mismatch" },
    { label: "material proof", options: { sourceDrift: true }, rejection: "material_proof_mismatch" },
  ] satisfies Array<{ label: string; options: Options; rejection: ApplicationSubmitFenceDiagnostic["rejection"] }>

  it.each(fenceRejections)("observes only the fixed marker rejection class for $label", async ({ options, rejection }) => {
    const request = await fixture(options)
    const diagnosticCapture: ApplicationSubmitFenceDiagnosticCapture = {}
    await expect(request.inspect(undefined, diagnosticCapture)).resolves.toEqual({ kind: "inactive" })
    expect(diagnosticCapture.value).toEqual({ phase: "marker", rejection })
    expect(JSON.stringify(diagnosticCapture)).not.toContain(content)
  })

  it("distinguishes marker and boundary lineage supersession without changing their result", async () => {
    const marker = await fixture({ superseded: true })
    const markerDiagnostic: ApplicationSubmitFenceDiagnosticCapture = {}
    await expect(marker.inspect(undefined, markerDiagnostic)).resolves.toEqual({ kind: "superseded" })
    expect(markerDiagnostic.value).toEqual({ phase: "marker", rejection: "lineage_superseded" })

    const boundary = await fixture({ superseded: true, checkpoint: "submission_request_started", marker: "exact" })
    const boundaryDiagnostic: ApplicationSubmitFenceDiagnosticCapture = {}
    await expect(boundary.inspect(boundary.expected, boundaryDiagnostic)).resolves.toEqual({ kind: "inactive" })
    expect(boundaryDiagnostic.value).toEqual({ phase: "boundary", rejection: "lineage_superseded" })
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

  it("rejects a signed approval row pointing at another application", async () => {
    const request = await fixture({ approval: "wrong-scope" })
    await expect(request.inspect()).rejects.toMatchObject({ code: "approval_scope_mismatch" })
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
    const diagnosticCapture: ApplicationSubmitFenceDiagnosticCapture = {}
    await expect(request.inspect({ ...request.expected, ...previous }, diagnosticCapture)).resolves.toEqual({ kind: "inactive" })
    expect(diagnosticCapture.value).toEqual({ phase: "boundary", rejection: "attempt_mismatch" })
  })

  it("keeps an unproven post-marker Stop conservative after rechecking current material", async () => {
    const request = await fixture({ stopped: true, sourceDrift: true, checkpoint: "submission_request_started", marker: "exact" })
    await expect(request.inspect(request.expected)).resolves.toEqual({ kind: "reviewed_stop_unproven" })
    expect(readSelectedJobReviewedArtifactWithClient).toHaveBeenCalledOnce()
    expect(persistReviewedSubmissionStopBeforeRelease).not.toHaveBeenCalled()
  })

  it("records the distinct stop result only after the exact reviewed proof remains current", async () => {
    const request = await fixture({ stopped: true, checkpoint: "submission_request_started", marker: "exact" })
    persistReviewedSubmissionStopBeforeRelease.mockResolvedValueOnce(true)
    await expect(request.inspect(request.expected)).resolves.toEqual({ kind: "stopped_before_release" })
    expect(persistReviewedSubmissionStopBeforeRelease).toHaveBeenCalledWith(request.client, request.scope, request.expected)
  })

  it("keeps ordinary unmarked legacy Stop behavior separate from the reviewed boundary", async () => {
    const request = await fixture({ stopped: true, hint: {}, artifact: "legacy", browser: "absent",
      checkpoint: "submission_request_started", marker: "exact" })
    await expect(request.inspect({ kind: "legacy" })).resolves.toEqual({ kind: "stopped" })
    expect(persistReviewedSubmissionStopBeforeRelease).not.toHaveBeenCalled()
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
    expect(request.query).not.toHaveBeenCalledWith(expect.stringContaining("pg_advisory_xact_lock"), expect.anything())
    expect(readSelectedJobReviewedArtifactWithClient).not.toHaveBeenCalled()
  })
})
