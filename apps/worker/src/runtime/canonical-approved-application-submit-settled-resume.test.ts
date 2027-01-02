import type { PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING, type TaskGraphFinalSummaryBinding } from "./subagents/task-graph-final-summary-binding.js"
import { buildGroundedTaskGraphFinalResponse } from "./subagents/task-graph-final-response.js"
import { reduceTaskGraphFinalSummary } from "./subagents/task-graph-final-summary.js"
import type { TurnEngineTerminalGuard } from "./turns/turn-engine-terminal-commit.js"
import type { TurnLease } from "./turns/lease.js"

const m = vi.hoisted(() => ({ claim: vi.fn(), read: vi.fn(), tenant: vi.fn(), admission: vi.fn(), copies: vi.fn(), manifest: vi.fn(), commit: vi.fn(), approvals: vi.fn() }))
vi.mock("./turns/approved-fill-terminal-claim.js", () => ({ getApprovedFillTerminalClaim: m.claim }))
vi.mock("./turns/approved-fill-settled-terminal-proof.js", () => ({ readApprovedFillSettledTerminalProof: m.read }))
vi.mock("./turns/turn-engine-owner-sql.js", () => ({ turnEngineTenantTransaction: m.tenant }))
vi.mock("./session-gate.js", async importOriginal => ({
  ...await importOriginal<typeof import("./session-gate.js")>(), sessionTerminalAdmissionKindFor: m.admission,
}))
vi.mock("./finalizer.js", async importOriginal => ({ ...await importOriginal<typeof import("./finalizer.js")>(), taskGraphFinalSummaryCopiesMatch: m.copies }))
vi.mock("./subagents/task-graph-final-source-manifest.js", () => ({ buildTaskGraphFinalSourceManifest: m.manifest }))
vi.mock("./turns/turn-engine-terminal-commit.js", () => ({ commitTurnTerminal: m.commit }))
vi.mock("./approval/pg-store.js", () => ({ createPgApprovalStore: m.approvals }))

import { prepareCanonicalApprovedApplicationSubmitSettledResume } from "./canonical-approved-application-submit-settled-resume.js"
import type { ApprovedFillSettledTerminalProof } from "./turns/approved-fill-settled-terminal-proof.js"

const now = new Date("2026-12-22T10:00:00Z")
const lease: TurnLease = { turnId: "fill-turn", sessionId: "session", userId: "user", ownerId: "worker", leaseVersion: 4,
  leaseStartedAt: new Date(now.getTime() - 1_000), leaseExpiresAt: new Date(now.getTime() + 30_000) }
const proof = { schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1", userId: lease.userId, sessionId: lease.sessionId,
  fillTurnId: lease.turnId, rootTaskId: "root", applicationTaskId: "application", jobId: "job", turnOwnerId: lease.ownerId,
  turnLeaseVersion: lease.leaseVersion, turnLeaseStartedAt: lease.leaseStartedAt.toISOString(), turnLeaseExpiresAt: lease.leaseExpiresAt.toISOString(),
  rootAttemptCount: 1, fillerTaskId: "filler", fillerAttemptCount: 2, sourceTurnId: "source", sourceGraphRevision: 7, sourceRootTaskId: "source-root",
  writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "review-call", reviewHash: "a".repeat(64),
  reviewedArtifactId: "artifact", reviewedArtifactVersion: 2, reviewedContentHash: "b".repeat(64), sourceDigest: "c".repeat(64),
  artifactHash: "d".repeat(64), approvalId: "approval", approvalRevision: 8, approvalScopeHash: "e".repeat(64),
  approvalConsumedAt: now.toISOString(), materialHash: "f".repeat(64), answersHash: "1".repeat(64), workerTaskId: "submit-worker",
  outboxId: "submit-outbox", submissionAttemptId: "attempt", outboxPublishedAt: now.toISOString(), queuedEventId: "queued",
  executionId: "execution", startedEventId: "started", settledEventId: "settled", terminalEventId: "terminal",
  terminalState: "completed", attemptsMade: 1, attempts: 3, submittedResponsePresent: true } as unknown as ApprovedFillSettledTerminalProof
const binding = { rootTaskId: proof.rootTaskId, graphRevision: 3, members: [{ taskId: proof.fillerTaskId, templateId: "application_filler",
  role: "application_filler", taskType: "application_fill_for_review", taskStatus: "completed" }],
  summary: reduceTaskGraphFinalSummary({ graphRevision: 3, nodes: [] }) } as unknown as TaskGraphFinalSummaryBinding

function fixture(sessionStatus = "running") {
  const query = vi.fn(async (sql: string) => ({ rows: sql.includes('SELECT turn."id"')
    && ["running", "waiting_for_user", "completed"].includes(sessionStatus) ? [{ id: lease.turnId }] : [] }))
  const client = { query } as unknown as PoolClient
  const pool = { connect: vi.fn() }
  const checkCompletion = vi.fn(async () => ({ ok: true as const, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding }))
  const state = { scope: { userId: lease.userId }, source: "user", executionMode: "canonical_task_graph", goal: "Submit the reviewed application",
    rootTaskId: proof.rootTaskId, modelProfileSnapshot: {}, resume: { nextOrdinal: 2, inputThroughSequence: 11n, stepCount: 1,
      toolCallCount: 2, usage: { inputTokens: 10, outputTokens: 5, estimatedCostUsd: 0.001 } } } as never
  m.claim.mockImplementation(current => current === lease ? proof : undefined)
  m.tenant.mockImplementation(async (_pool, _userId, operation) => operation(client))
  m.admission.mockResolvedValue("approved_fill")
  m.copies.mockReturnValue(true)
  m.manifest.mockReturnValue(null)
  m.approvals.mockReturnValue({ inspectSubmissionInTransaction: vi.fn() })
  m.commit.mockImplementation(async (_pool, terminal, guard) => {
    const decision = await (guard as TurnEngineTerminalGuard)(client, terminal as never, {} as never)
    if (!decision.ok) throw new Error("terminal revalidation denied")
    return { status: "completed", finalItemId: (terminal as { finalItemId: string }).finalItemId, events: [] }
  })
  return { client, query, pool, state, checkCompletion, rootTasks: { checkCompletion }, input: { pool, lease, state, proof, rootTasks: { checkCompletion },
    signal: new AbortController().signal, now: () => now } }
}

beforeEach(() => { vi.clearAllMocks() })

describe("settled approved Fill completion caller", () => {
  it("uses the exact settled proof and existing terminal writer without dispatching submission", async () => {
    const f = fixture()
    m.read.mockResolvedValue(proof)
    const prepared = await prepareCanonicalApprovedApplicationSubmitSettledResume(f.input)
    await expect(prepared.commit()).resolves.toMatchObject({ status: "completed", finalItemId: expect.stringContaining("approved-fill-resume:") })
    expect(m.read).toHaveBeenCalledTimes(2)
    expect(m.approvals).toHaveBeenCalledWith(f.pool, { userId: lease.userId })
    expect(m.commit).toHaveBeenCalledOnce()
    expect(f.checkCompletion).toHaveBeenCalledTimes(2)
    expect(m.commit.mock.calls[0]?.[3]).toMatchObject({ approvedFillResumeStep: expect.any(Object) })
    const groundedResponse = buildGroundedTaskGraphFinalResponse(binding, "settled_submission_verified")
    const terminal = m.commit.mock.calls[0]?.[1] as { finalContent: { text: string; final: { response: string } }; response: string }
    expect(terminal.finalContent).toMatchObject({ text: groundedResponse, final: { response: groundedResponse } })
    expect(JSON.parse(terminal.response)).toMatchObject({ response: groundedResponse })
    expect(groundedResponse).toContain("ApplyMate's durable records verify that this application was submitted. Employer receipt is not confirmed.")
    expect(m.copies.mock.calls[0]?.[5]).toBe("settled_submission_verified")
  })

  it("revalidates completed Sessions only inside the settled completion path", async () => {
    const f = fixture("completed")
    m.read.mockResolvedValue(proof)
    const prepared = await prepareCanonicalApprovedApplicationSubmitSettledResume(f.input)
    await expect(prepared.commit()).resolves.toMatchObject({ status: "completed" })
    const revalidation = f.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('SELECT turn."id"'))?.[0]
    expect(revalidation).toContain(`session."status" IN ('running','waiting_for_user','completed')`)
  })

  it.each(["paused", "aborted", "archived", "failed"])("does not revalidate a settled completion from Session status %s", async sessionStatus => {
    const f = fixture(sessionStatus)
    m.read.mockResolvedValue(proof)
    await expect(prepareCanonicalApprovedApplicationSubmitSettledResume(f.input)).rejects.toThrow("settled_not_admitted")
    expect(f.checkCompletion).not.toHaveBeenCalled()
    expect(m.commit).not.toHaveBeenCalled()
  })

  it("revalidates pending Stop at the terminal guard and writes no completion after proof is fenced", async () => {
    const f = fixture()
    m.read.mockResolvedValueOnce(proof).mockResolvedValueOnce(null)
    const prepared = await prepareCanonicalApprovedApplicationSubmitSettledResume(f.input)
    await expect(prepared.commit()).rejects.toThrow("terminal revalidation denied")
    expect(m.read).toHaveBeenCalledTimes(2)
    expect(m.commit).toHaveBeenCalledOnce()
    expect(f.checkCompletion).toHaveBeenCalledOnce()
  })

  it("rejects proof drift before asking the terminal writer", async () => {
    const f = fixture()
    m.read.mockResolvedValue({ ...proof, terminalEventId: "other-terminal" })
    await expect(prepareCanonicalApprovedApplicationSubmitSettledResume(f.input)).rejects.toThrow("settled_not_admitted")
    expect(m.commit).not.toHaveBeenCalled()
  })
})
