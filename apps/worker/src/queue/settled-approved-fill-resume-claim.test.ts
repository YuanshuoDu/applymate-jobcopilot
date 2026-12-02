import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { claimParkedSettledFillResume, lockSettledFillResumeScope, type SettledFillResumeReceipt } from "./settled-approved-fill-resume-claim.js"

const payload: SettledFillResumeReceipt["payload"] = {
  schemaVersion: "agent-harness.v2.settled-approved-fill-resume.v1", userId: "owner", sessionId: "session", fillTurnId: "fill",
  rootTaskId: "root", applicationTaskId: "application", jobId: "job", approvalId: "application-fill:application:fill",
  constraintHash: "a".repeat(64), workerTaskId: "worker", submissionAttemptId: "attempt", executionId: "execution",
  startedEventId: "evt_execution", settledEventId: "settled", terminalEventId: "observed",
}
const decidedAt = new Date("2026-12-01T10:00:00Z"), expiresAt = new Date("2026-12-01T10:15:00Z")
const itemId = "agent-wait:approval:" + payload.approvalId, toolCallId = "application-submit:application"
const resolved = {
  title: "Final submission authorization", body: "Review before sending.", revision: 3, expiresAt, decidedAt,
  content: {
    waitKind: "approval", approvalId: payload.approvalId, toolCallId, action: "submit_application",
    title: "Final submission authorization", body: "Review before sending.", impact: { externalSubmission: true, jobId: "job" },
    scopeHash: payload.constraintHash, receiptRevision: 3, expiresAt: expiresAt.toISOString(),
    decision: "approved", respondedAt: decidedAt.toISOString(), responseAvailable: true,
  },
  resolution: { waitKind: "approval", waitId: payload.approvalId, itemId, turnId: "fill", toolCallId, status: "approved", nextTurnRevision: 5, answerAvailable: false },
}
const waitingResult = { status: "waiting_for_approval", stepCount: 2, toolCallCount: 1, finalItemId: null, waitId: payload.approvalId }
function event(type: string, id: string, sequence: string, actor: string, item: string | null, causation: string | null,
  key: string, payload: unknown, explicitCorrelation?: string) {
  const body = payload as Record<string, unknown>
  const approvalId = body.approvalId ?? body.waitId
  return { id, sessionId: "session", turnId: "fill", itemId: item, taskId: "application", sequence, type, actor,
    correlationId: explicitCorrelation ?? approvalId, causationId: causation, idempotencyKey: key, payload }
}
function lineageWait(currentHash: string, initialHash = currentHash, rotationHash?: string) {
  const approvalId = payload.approvalId
  const issued = event("approval.requested", "event-issued", "1", "orchestrator", null, null,
    "approval:" + approvalId + ":requested", { approvalId, action: "submit_application", scopeHash: initialHash, revision: 3 })
  const rotation = rotationHash ? event("approval.receipt_rotated", "event-rotation", "2", "system", itemId, null,
    "approval:" + approvalId + ":receipt-rotated:" + rotationHash,
    { approvalId: "[REDACTED]", scopeHash: rotationHash, revision: 3 }, approvalId) : null
  const resolutionPayload = { waitKind: "approval", waitId: approvalId, itemId, turnId: "fill", toolCallId,
    status: "approved", nextTurnRevision: 5, answerAvailable: false }
  const resolutionEvent = event("approval.resolved", "event-resolved", "3", "user", itemId, itemId,
    "agent-wait-command:decision-a", resolutionPayload)
  return { ...resolved, content: { ...resolved.content, scopeHash: currentHash },
    resolution: resolutionPayload, lineageIssued: issued, lineageRotation: rotation, lineageResolved: resolutionEvent }
}
function fixture(options: { noSession?: boolean; noRoot?: boolean; turn?: Record<string, unknown>; wait?: unknown; rootResult?: unknown;
  leaseCount?: number | null; currentHash?: string; initialHash?: string; rotationHash?: string } = {}) {
  const currentPayload = { ...payload, constraintHash: options.currentHash ?? payload.constraintHash }
  const currentWait = lineageWait(currentPayload.constraintHash, options.initialHash ?? currentPayload.constraintHash, options.rotationHash)
  const turn = { status: "waiting_for_approval", revision: 5, leaseVersion: 4, completedAt: null, finalResponse: null, ...options.turn }
  const query = vi.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes('FROM "agent_sessions" AS session')) return { rows: options.noSession ? [] : [{ id: "session" }] }
    if (sql.startsWith('SELECT "status","revision"')) return { rows: [turn] }
    if (sql.includes('SELECT "id","result" FROM "sub_agent_tasks"')) return { rows: options.noRoot ? [] : [{ id: "root",
      result: options.rootResult === undefined ? waitingResult : options.rootResult }] }
    if (sql.includes('FROM "agent_approvals"')) return { rows: options.wait === null ? [] : [options.wait ?? currentWait] }
    if (sql.includes('SELECT "id","taskId","ordinal"')) return { rows: [
      { id: "step-a", taskId: "root", ordinal: 0, attempt: 1, status: "completed", completedAt: decidedAt,
        inputThroughSequence: "1", inputTokens: 7, outputTokens: 2, estimatedCostUsd: "0.00100000" },
      { id: "step-b", taskId: "root", ordinal: 1, attempt: 1, status: "waiting_for_tool", completedAt: decidedAt,
        inputThroughSequence: "9007199254740993", inputTokens: 3, outputTokens: 5, estimatedCostUsd: "0.00200000" },
    ] }
    if (sql.includes('FROM "agent_items"')) return { rows: [{ id: "tool", stepId: "step-a", type: "tool_call", status: "completed" }] }
    if (sql.includes('FROM "agent_events"')) return { rows: [] }
    if (sql.includes('SELECT MAX("ordinal")')) return { rows: [{ maxOrdinal: 3 }] }
    if (sql.includes('UPDATE "agent_turns" AS turn')) return { rowCount: options.leaseCount === undefined ? 1 : options.leaseCount,
      rows: [{ leaseVersion: 5, leaseStartedAt: decidedAt, leaseExpiresAt: new Date(decidedAt.getTime() + 30_000) }] }
    throw new Error("Unexpected parked scope query")
  })
  const client = { query } as unknown as PoolClient
  const lock = () => lockSettledFillResumeScope(client, currentPayload)
  return { query, lock, claim: async () => {
    const scope = await lock()
    return scope && claimParkedSettledFillResume(client, scope, currentPayload)
  } }
}

describe("parked settled Fill claim", () => {
  it("locks exact Session then Turn then Root, and derives an unpublished lease from the approved Wait and exact accounting", async () => {
    const test = fixture(), picked = await test.claim()
    expect(picked?.lease).toMatchObject({ userId: "owner", turnId: "fill", sessionId: "session", leaseVersion: 5,
      leaseStartedAt: decidedAt, leaseExpiresAt: new Date(decidedAt.getTime() + 30_000) })
    expect(picked?.accounting).toMatchObject({ nextOrdinal: 4, stepCount: 2, toolCallCount: 1,
      inputThroughSequence: 9007199254740993n, usage: { inputTokens: 10, outputTokens: 7, estimatedCostUsd: 0.003 } })
    const calls = test.query.mock.calls
    expect(calls.slice(0, 3).map(([sql]) => sql.match(/FROM "[^"]+"/)?.[0])).toEqual(['FROM "agent_sessions"', 'FROM "agent_turns"', 'FROM "sub_agent_tasks"'])
    expect(calls.slice(0, 3).every(([sql]) => sql.includes("FOR UPDATE"))).toBe(true)
    expect(calls[3]?.[0]).toContain("'turn.resumed'")
    expect(calls[3]?.[0]).toContain("'agent.turn.wakeup','agent.turn.dispatch'")
    expect(calls[3]?.[0]).toContain('pending."consumedByStepId" IS NULL')
    expect(calls.at(-1)?.[0]).toContain('turn."leaseStartedAt" IS NULL')
  })

  it("admits the current hash authenticated by a canonical rotation while retaining the original issuance", async () => {
    const currentHash = "b".repeat(64), initialHash = "a".repeat(64)
    const test = fixture({ currentHash, initialHash, rotationHash: currentHash })
    expect(await test.claim()).toMatchObject({ lease: { turnId: "fill" } })
    const read = test.query.mock.calls.find(([sql]) => sql.includes('FROM "agent_approvals"'))?.[0] ?? ""
    expect(read).toContain("approval.receipt_rotated")
    expect(read.includes("issued.\"payload\"->>'scopeHash'=$9")).toBe(false)
  })

  it("does not claim when the current receipt is not the latest authenticated rotation", async () => {
    const test = fixture({ currentHash: "b".repeat(64), initialHash: "a".repeat(64), rotationHash: "c".repeat(64) })
    expect(await test.claim()).toBeNull()
    expect(test.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
  })

  it.each(["missing rotation", "cross-approval rotation", "post-decision rotation", "unredacted rotation payload"] as const)(
    "does not claim on %s lineage", async fault => {
      const currentHash = "b".repeat(64), initialHash = "a".repeat(64)
      const wait = lineageWait(currentHash, initialHash, currentHash)
      const rotationRow = wait.lineageRotation
      if (fault === "missing rotation") wait.lineageRotation = null
      else if (rotationRow && fault === "cross-approval rotation") wait.lineageRotation = { ...rotationRow, correlationId: "other-approval" }
      else if (rotationRow && fault === "post-decision rotation") wait.lineageRotation = { ...rotationRow, sequence: "4" }
      else if (rotationRow && fault === "unredacted rotation payload") wait.lineageRotation = { ...rotationRow,
        payload: { approvalId: payload.approvalId, scopeHash: currentHash, revision: 3 } }
      const test = fixture({ currentHash, initialHash, wait })
      expect(await test.claim()).toBeNull()
      expect(test.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
    })

  it.each([
    { noSession: true },
    { noRoot: true },
    { turn: { status: "in_progress" } },
    { turn: { status: "queued" } },
    { turn: { revision: 6 } },
    { wait: null },
    { wait: { ...resolved, resolution: { ...resolved.resolution, status: "rejected" } } },
    { wait: { ...resolved, content: { ...resolved.content, scopeHash: "b".repeat(64) } } },
    { rootResult: { ...waitingResult, toolCallCount: 2 } },
    { rootResult: { ...waitingResult, finalItemId: "other-final" } },
  ])("rejects unavailable ownership, changed Wait or incompatible pending result before the provisional write", async options => {
    const test = fixture(options)
    expect(await test.claim()).toBeNull()
    expect(test.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
  })

  it("treats a known failed CAS as unavailable and an unknown lease write as an error", async () => {
    await expect(fixture({ leaseCount: 0 }).claim()).resolves.toBeNull()
    await expect(fixture({ leaseCount: null }).claim()).rejects.toThrow("settled_fill_resume_lease_unconfirmed")
  })
})
