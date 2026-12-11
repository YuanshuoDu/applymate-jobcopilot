import { describe, expect, it, vi } from "vitest"
import { hashApprovalNonce, hashApprovalScope } from "@jobcopilot/agent-protocol"
import { hashReviewedApplicationMaterialProof, type ReviewedApplicationMaterialProof } from "@jobcopilot/shared"
import { protocolScope } from "./approval/types.js"
import {
  lockOrCreateReviewedApplicationTask, readReviewedApplicationReviewBinding, readReviewedApplicationReviewReplay,
  writeReviewedApplicationReviewBinding, REVIEW_BINDING_EVENT, REVIEW_BINDING_SCHEMA, type ReviewedApplicationReviewBinding,
} from "./reviewed-application-review-task.js"

const scope = { userId: "user-1", sessionId: "session-1", jobId: "job-1", resumeId: "resume-1", now: new Date("2026-11-21T10:00:00.000Z") }
const proof: ReviewedApplicationMaterialProof = {
  jobId: scope.jobId, sourceTurnId: "source-turn-1", rootTaskId: "root-1", graphRevision: 7,
  writerTaskId: "writer-1", reviewerTaskId: "reviewer-1", reviewerToolCallId: "review-call-1",
  reviewHash: `sha256:${"a".repeat(64)}`, artifactId: "draft-1", version: 2,
  contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: `sha256:${"c".repeat(64)}`,
}
const materialHash = (await hashReviewedApplicationMaterialProof(proof))!
const binding: ReviewedApplicationReviewBinding = {
  schemaVersion: REVIEW_BINDING_SCHEMA, approvalId: "reviewed-application-review:review-turn-1", reviewTurnId: "review-turn-1",
  applicationTaskId: "application-1", userId: scope.userId, sessionId: scope.sessionId, jobId: scope.jobId,
  proof,
  receiptScope: {
    action: "review_application", toolCallId: "review_application:review-turn-1", resourceHash: "d".repeat(64),
    materialHash, answersHash: "f".repeat(64), revision: 4, expiresAt: "2026-11-21T10:30:00.000Z",
  },
}

function readyRow(overrides: Record<string, unknown> = {}) {
  return { id: "application-1", userId: scope.userId, sessionId: scope.sessionId, jobId: scope.jobId, resumeId: scope.resumeId,
    status: "waiting_for_user", checkpoint: "materials_ready", workerTaskId: null, fillTurnId: null,
    fillTurnSessionId: null, fillTurnUserId: null, startedAt: null, completedAt: null, ...overrides }
}

async function replayFixture(overrides: { request?: Record<string, unknown>; started?: Record<string, unknown> } = {}) {
  const expiresAt = new Date(binding.receiptScope.expiresAt), decidedAt = new Date("2026-11-21T10:05:00.000Z")
  const nonceHash = await hashApprovalNonce("replay-test-nonce")
  const receiptScope = { userId: binding.userId, sessionId: binding.sessionId, turnId: binding.reviewTurnId, jobId: binding.jobId,
    toolCallId: binding.receiptScope.toolCallId, action: "review_application" as const, resourceHash: binding.receiptScope.resourceHash,
    materialHash: binding.receiptScope.materialHash, answersHash: binding.receiptScope.answersHash,
    revision: binding.receiptScope.revision, expiresAt }
  const scopeHash = await hashApprovalScope(protocolScope(receiptScope, nonceHash))
  const approval = { id: binding.approvalId, userId: binding.userId, sessionId: binding.sessionId, turnId: binding.reviewTurnId,
    taskId: binding.applicationTaskId, jobId: binding.jobId, toolCallId: binding.receiptScope.toolCallId, type: "review_application",
    status: "approved", resourceHash: binding.receiptScope.resourceHash, materialHash: binding.receiptScope.materialHash,
    answersHash: binding.receiptScope.answersHash, scopeHash, nonceHash, revision: binding.receiptScope.revision, expiresAt, decidedAt,
    consumedAt: null, payload: { applicationTaskId: binding.applicationTaskId, jobId: binding.jobId },
    impact: { externalSubmission: false, jobId: binding.jobId }, title: "Review selected application",
    body: "Approve these reviewed materials for a later form fill. This approval does not authorize submission." }
  const waitId = `agent-wait:approval:${binding.approvalId}`
  const request = { sessionId: binding.sessionId, turnId: binding.reviewTurnId, itemId: null, taskId: binding.applicationTaskId,
    type: "approval.requested", actor: "orchestrator", correlationId: binding.approvalId,
    idempotencyKey: `approval:${binding.approvalId}:requested`,
    payload: { action: "review_application", approvalId: binding.approvalId, revision: binding.receiptScope.revision, scopeHash },
    ...overrides.request }
  const started = { sessionId: binding.sessionId, turnId: binding.reviewTurnId, itemId: waitId, taskId: null,
    type: "item.started", actor: "orchestrator", correlationId: waitId, idempotencyKey: `agent-wait:${waitId}:started`,
    payload: { approvalId: binding.approvalId, itemId: waitId, toolCallId: binding.receiptScope.toolCallId, waitKind: "approval" },
    ...overrides.started }
  const item = { id: waitId, sessionId: binding.sessionId, turnId: binding.reviewTurnId, stepId: null, taskId: null,
    type: "approval_request", status: "completed", phase: "commentary", revision: 1, startedAt: scope.now,
    completedAt: decidedAt, content: { action: "review_application", approvalId: binding.approvalId, body: approval.body,
      decision: "approved", expiresAt: expiresAt.toISOString(), impact: approval.impact, receiptRevision: binding.receiptScope.revision,
      respondedAt: decidedAt.toISOString(), responseAvailable: true, scopeHash, title: approval.title,
      toolCallId: binding.receiptScope.toolCallId, waitKind: "approval" } }
  const bindingRow = { taskId: binding.applicationTaskId, type: REVIEW_BINDING_EVENT, actor: "worker",
    body: "Reviewed application approval binding recorded.", data: binding }
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes('FROM "application_task_events"')) return { rows: [bindingRow], rowCount: 1 }
    if (sql.includes('FROM "agent_events"')) return { rows: [params[2] === "approval.requested" ? request : started], rowCount: 1 }
    if (sql.includes('FROM "agent_items"')) return { rows: [item], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  })
  return { client: { query } as never, query, input: { value: approval,
    lease: { userId: binding.userId, sessionId: binding.sessionId, turnId: binding.reviewTurnId } as never,
    intent: { jobId: binding.jobId, sourceTurnId: proof.sourceTurnId }, proof, applicationTaskId: binding.applicationTaskId,
    approvalId: binding.approvalId, toolCallId: binding.receiptScope.toolCallId,
    hashes: { resourceHash: binding.receiptScope.resourceHash, materialHash: binding.receiptScope.materialHash,
      answersHash: binding.receiptScope.answersHash }, title: approval.title, body: approval.body, now: scope.now } }
}

describe("reviewed application review task binding", () => {
  it("reports only a fixed replay-denial stage in explicit test mode", async () => {
    vi.stubEnv("NODE_ENV", "test")
    vi.stubEnv("AGENT_REVIEWED_APPLICATION_REVIEW_ISSUANCE_DIAGNOSTICS", "1")
    const output = vi.spyOn(console, "info").mockImplementation(() => undefined)
    try {
      await expect(readReviewedApplicationReviewReplay({ query: vi.fn() } as never, {
        value: null, lease: {} as never, intent: { jobId: scope.jobId, sourceTurnId: proof.sourceTurnId }, proof,
        applicationTaskId: "application-1", approvalId: "review-1", toolCallId: "call-1",
        hashes: { resourceHash: "a", materialHash: "b", answersHash: "c" }, title: "title", body: "body", now: scope.now,
      })).resolves.toBeNull()
      expect(output).toHaveBeenCalledExactlyOnceWith("reviewed_application_review_replay_denied=receipt")
    } finally {
      output.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it("replays an approved Wait using the writer's taskless item.started event", async () => {
    const fixture = await replayFixture()
    await expect(readReviewedApplicationReviewReplay(fixture.client, fixture.input)).resolves.toEqual({
      status: "approved", approvalId: binding.approvalId, waitItemId: `agent-wait:approval:${binding.approvalId}`,
    })
    expect(fixture.query).toHaveBeenCalledWith(expect.stringContaining('FROM "agent_events"'),
      [binding.sessionId, binding.reviewTurnId, "approval.requested", `approval:${binding.approvalId}:requested`])
    expect(fixture.query).toHaveBeenCalledWith(expect.stringContaining('FROM "agent_events"'),
      [binding.sessionId, binding.reviewTurnId, "item.started", `agent-wait:agent-wait:approval:${binding.approvalId}:started`])
  })

  it.each([
    ["ApplicationTask-bound Wait event", { started: { taskId: binding.applicationTaskId } }],
    ["foreign Task-bound Wait event", { started: { taskId: "another-application" } }],
    ["foreign-Session Wait event", { started: { sessionId: "another-session" } }],
    ["unbound approval request", { request: { taskId: null } }],
  ])("rejects a replay with a %s", async (_name, overrides) => {
    const fixture = await replayFixture(overrides)
    await expect(readReviewedApplicationReviewReplay(fixture.client, fixture.input)).resolves.toBeNull()
    expect(fixture.query.mock.calls.some(([sql]) => sql.includes('FROM "agent_items"'))).toBe(false)
  })

  it("creates one same-Session ready task without an upsert reset", async () => {
    const query = vi.fn(async (sql: string, _params?: readonly unknown[]) => sql.includes("INSERT INTO \"application_tasks\"")
      ? { rows: [], rowCount: 1 } : { rows: [readyRow()], rowCount: 1 })
    await expect(lockOrCreateReviewedApplicationTask({ query } as never, scope)).resolves.toBe("application-1")
    expect(query.mock.calls[0]?.[0]).toContain("ON CONFLICT (\"userId\",\"jobId\") DO NOTHING")
    expect(query.mock.calls[0]?.[0]).not.toContain("DO UPDATE")
    expect(query.mock.calls[0]?.[1]?.[4]).toBe(scope.resumeId)
    expect(query.mock.calls[1]?.[0]).toContain("FOR UPDATE")
  })

  it.each([
    ["another Session", { sessionId: "other-session" }],
    ["different resume", { resumeId: "other-resume" }],
    ["protected checkpoint", { checkpoint: "form_fill_queued" }],
    ["non-ready status", { status: "filling" }],
    ["existing worker task", { workerTaskId: "worker-task-1" }],
    ["existing fill Turn", { fillTurnId: "fill-turn-1" }],
    ["prior Worker attempt", { startedAt: new Date() }],
    ["completed attempt", { completedAt: new Date() }],
  ])("refuses to reuse %s", async (_name, overrides) => {
    const query = vi.fn(async (sql: string) => sql.includes("INSERT INTO")
      ? { rows: [], rowCount: 0 } : { rows: [readyRow(overrides)], rowCount: 1 })
    await expect(lockOrCreateReviewedApplicationTask({ query } as never, scope)).resolves.toBeNull()
  })

  it("stores proof identities and canonical receipt scope without letter content or nonce", async () => {
    const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({ rows: [] as unknown[], rowCount: 1 }))
    await writeReviewedApplicationReviewBinding({ query } as never, binding, scope.now)
    const [sql, params] = query.mock.calls[0]!
    expect(sql).toContain("application_task_events")
    const data = JSON.parse(String(params?.[4])) as Record<string, unknown>
    expect(data).toEqual(binding)
    expect(JSON.stringify(data)).not.toContain("nonce")
    expect(JSON.stringify(data)).not.toContain("letter")
  })

  it("replays only one exact private event and rejects duplicates or malformed extra fields", async () => {
    const row = { taskId: binding.applicationTaskId, type: REVIEW_BINDING_EVENT, actor: "worker",
      body: "Reviewed application approval binding recorded.", data: binding }
    const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({ rows: [row] as unknown[], rowCount: 1 }))
    const readBinding = () => readReviewedApplicationReviewBinding({ query } as never, binding.applicationTaskId, binding.reviewTurnId, binding.approvalId)
    await expect(readBinding()).resolves.toEqual(binding)
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining(`("data"->>'reviewTurnId'=$3 OR "data"->>'approvalId'=$4)`),
      [binding.applicationTaskId, REVIEW_BINDING_EVENT, binding.reviewTurnId, binding.approvalId])
    query.mockResolvedValueOnce({ rows: [{ ...row, data: { ...binding, letter: "private" } }], rowCount: 1 })
    await expect(readBinding()).resolves.toBeNull()
    query.mockResolvedValueOnce({ rows: [{ ...row, data: { ...binding,
      proof: { ...proof, reviewHash: `sha256:${"7".repeat(64)}` } } }], rowCount: 1 })
    await expect(readBinding()).resolves.toBeNull()
    query.mockResolvedValueOnce({ rows: [{ ...row, data: { ...binding, proof: JSON.stringify(proof) } }], rowCount: 1 })
    await expect(readBinding()).resolves.toBeNull()
    query.mockResolvedValueOnce({ rows: [{ ...row, data: { ...binding, receiptScope: JSON.stringify(binding.receiptScope) } }], rowCount: 1 })
    await expect(readBinding()).resolves.toBeNull()
    const mismatchedRow = { ...row, data: { ...binding, reviewTurnId: "other-turn" } }
    query.mockResolvedValueOnce({ rows: [mismatchedRow], rowCount: 1 })
    await expect(readBinding()).resolves.toBeNull()
    query.mockResolvedValueOnce({ rows: [row, mismatchedRow], rowCount: 2 })
    await expect(readBinding()).resolves.toBeNull()
  })
})
