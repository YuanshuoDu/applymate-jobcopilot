import { isDeepStrictEqual } from "node:util"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import {
  bindReviewedApplicationSubmissionMaterial,
  buildAgentSourceMaterialFenceKey,
  buildApplicationSubmissionManifest,
  hashAgentReceiptValue,
  hashApplicationSubmissionMaterial,
} from "@jobcopilot/shared"
import type { Pool, PoolClient } from "pg"
import { afterEach, describe, expect, it, vi } from "vitest"
import { protocolScope, type ApprovalScopeInput } from "../runtime/approval/types.js"
import { readSelectedJobReviewedArtifactWithClient, type SelectedJobReviewedArtifact } from "../runtime/selected-job-reviewed-artifact-read.js"
import { hashArtifactContent } from "../runtime/subagents/artifact-adapters.js"
const persistReviewedSubmissionStopBeforeRelease = vi.hoisted(() => vi.fn().mockResolvedValue(false))
vi.mock("./reviewed-application-submit-stop.js", () => ({ persistReviewedSubmissionStopBeforeRelease }))
import {
  inspectApplicationSubmitRequestFence, type ReviewedSubmitFenceDiagnosticObserver, type SubmissionRequestProof,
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
  attempt?: "wrong-user" | "wrong-job" | "wrong-receipt" | "wrong-constraint" | "wrong-hash" | "missing-id"
    | "settled" | "failed" | "missing" | "duplicate"
  approval?: "unconsumed" | "wrong-scope" | "wrong-tool" | "consumed-at-expiry"
  browser?: "absent" | "wrong-filler" | "expired-claim"
  artifact?: "legacy" | "tampered"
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
    resourceHash: hash.slice(7), materialHash, answersHash, revision: 3, expiresAt: new Date("2099-01-01T00:00:00.000Z"),
  }
  const nonceHash = "d".repeat(64)
  const constraintHash = await hashApprovalScope(protocolScope(approvalScope, nonceHash))
  const scope = { ...occurrence, constraintHash, turnId: fillTurnId }
  const approval = {
    ...approvalScope, id: approvalId, scopeHash: constraintHash, nonceHash, payload, title: "Submit", body: "Reviewed submission",
    taskId: options.approval === "wrong-scope" ? "other-task" : applicationTaskId, type: "submit_application",
    status: options.approval === "unconsumed" ? "approved" : "consumed", createdAt: new Date("2000-01-01T00:00:00Z"),
    decidedAt: new Date("2000-01-01T00:01:00Z"), consumedAt: options.approval === "unconsumed" ? null
      : options.approval === "consumed-at-expiry" ? approvalScope.expiresAt : consumedTime,
  }
  const task = {
    ...payload, id: applicationTaskId, userId, sessionId, fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId,
    status: "filling", checkpoint: options.checkpoint ?? "browser_active", workerTaskId: options.wrongWorker ? "old-job" : workerTaskId,
    confirmedAnswers: { eligible: options.staleAnswers ? "no" : "yes" },
  }
  const attempt = {
    id: options.attempt === "missing-id" ? "" : "reserved-attempt",
    userId: options.attempt === "wrong-user" ? "other-user" : userId,
    jobId: options.attempt === "wrong-job" ? "other-job" : jobId,
    constraintHash: options.attempt === "wrong-constraint" ? "e".repeat(64) : constraintHash,
    receiptId: options.attempt === "wrong-receipt" ? "old-receipt" : approvalId,
    artifactHash: options.attempt === "wrong-hash" ? "f".repeat(64) : approvalScope.resourceHash,
    state: options.attempt === "settled" ? "submitted" : options.attempt === "failed" ? "failed" : "reserved",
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
    if (sql.startsWith('SELECT "status" FROM "agent_sessions"')) return result([{ status: "running" }])
    if (sql.startsWith('SELECT "status" FROM "agent_turns"')) return result([{ status: "waiting_for_approval" }])
    if (sql.includes("turn.interrupted")) return result([{ stopped: !!options.stopped }])
    if (sql.includes('AS "hasRequest"')) return result([{ hasRequest: true, hasGoalRevision: false }])
    if (sql.includes('FROM "agent_approvals"')) return result([approval])
    if (sql.includes('FROM "agent_sessions"')) return result([{ id: sessionId }])
    if (sql.includes('FROM "sub_agent_tasks"')) return result([{ id: "filler", attemptCount: 2 }])
    if (sql.includes('FROM "agent_turns"')) return result([{ id: fillTurnId }])
    if (sql.includes('FROM "application_tasks"')) {
      return result(options.superseded ? [{ ...task, fillTurnId: "superseding-turn" }] : [task])
    }
    if (sql.includes('FROM "Job"')) return result([{ id: jobId }])
    if (sql.includes('FROM "submission_attempt"')) {
      expect(args).toEqual([approvalId, userId, jobId])
      if (options.attempt === "missing") return result([])
      return result(options.attempt === "duplicate" ? [attempt, attempt] : [attempt])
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
    inspect: (marker?: SubmissionRequestProof, observer?: ReviewedSubmitFenceDiagnosticObserver) =>
      inspectApplicationSubmitRequestFence(pool, client, scope, marker ? { kind: "boundary", marker } : { kind: "marker" }, observer),
  }
}

describe("reviewed application submit request proof", () => {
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

  it("reports only a fixed fence denial and cannot change the gate result", async () => {
    const request = await fixture({ attempt: "settled" })
    const observer = vi.fn()
    await expect(request.inspect(undefined, observer)).resolves.toEqual({ kind: "inactive" })
    expect(observer).toHaveBeenCalledWith({ phase: "marker", denial: "attempt_state_not_reserved" })

    const throwing = await fixture({ attempt: "settled" })
    await expect(throwing.inspect(undefined, () => { throw new Error("private diagnostic failure") }))
      .resolves.toEqual({ kind: "inactive" })
  })

  it.each([
    ["zero rows", { attempt: "missing" }, "attempt_rows_missing"],
    ["multiple rows", { attempt: "duplicate" }, "attempt_rows_multiple"],
    ["missing row id", { attempt: "missing-id" }, "attempt_id_missing"],
    ["wrong owner", { attempt: "wrong-user" }, "attempt_identity_mismatch"],
    ["wrong job", { attempt: "wrong-job" }, "attempt_identity_mismatch"],
    ["wrong receipt", { attempt: "wrong-receipt" }, "attempt_identity_mismatch"],
    ["wrong constraint", { attempt: "wrong-constraint" }, "attempt_constraint_mismatch"],
    ["submitted state", { attempt: "settled" }, "attempt_state_not_reserved"],
    ["failed state", { attempt: "failed" }, "attempt_state_not_reserved"],
  ] satisfies Array<[string, Options, string]>) ("reports %s while remaining inactive", async (_label, options, denial) => {
    const request = await fixture(options)
    const observer = vi.fn()
    await expect(request.inspect(undefined, observer)).resolves.toEqual({ kind: "inactive" })
    expect(observer).toHaveBeenCalledWith({ phase: "marker", denial })

    const boundary = await fixture({ ...options, checkpoint: "submission_request_started", marker: "exact" })
    const boundaryObserver = vi.fn()
    await expect(boundary.inspect(boundary.expected, boundaryObserver)).resolves.toEqual({ kind: "inactive" })
    expect(boundaryObserver).toHaveBeenCalledWith({ phase: "boundary", denial })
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
    await expect(request.inspect({ ...request.expected, ...previous })).resolves.toEqual({ kind: "inactive" })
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
