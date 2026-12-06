import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import type { LeasePool } from "./lease.js"
import {
  hasVerifiedActiveReviewedFillSubmission,
  listActiveReviewedFillDispatchNominations,
} from "./active-reviewed-fill-dispatch-recovery.js"
import type { ActiveReviewedFillReclaimReceipt } from "./active-reviewed-fill-reclaim-receipt.js"

const receipt: ActiveReviewedFillReclaimReceipt = {
  schemaVersion: "agent-harness.v2.active-reviewed-fill-reclaim.v1", generationEventId: "generation-1",
  sourceTurnId: "source-1", rootTaskId: "root-1", rootAttemptCount: 1, rootLeaseOwnerId: "owner-1",
  rootLeaseExpiresAt: "2030-01-01T00:02:00.000Z", fillerTaskId: "filler-1", fillerAttemptCount: 2,
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", fillTurnId: "turn-1", applicationTaskId: "app-1",
  jobId: "job-1", workerTaskId: "worker-task-1", approvalId: "approval-1", constraintHash: "a".repeat(64),
  reservationId: "reservation-1", artifactHash: "b".repeat(64), consumedAt: "2030-01-01T00:00:00.000Z",
  executionId: "execution-1", startEventId: "evt_execution-1", turnOwnerId: "owner-1", turnLeaseVersion: 4,
  turnLeaseStartedAt: "2030-01-01T00:00:00.000Z", generationLeaseExpiresAt: "2030-01-01T00:00:30.000Z",
  turnRevision: 7, effectiveLeaseExpiresAt: "2030-01-01T00:02:00.000Z", effectiveRootLeaseExpiresAt: "2030-01-01T00:02:00.000Z",
  priorDispatchId: "dispatch-1", priorDispatchKey: "turn-dispatch:turn-1", priorDispatchOwnerId: "owner-1",
  priorDispatchAttemptCount: 3, priorDispatchPublishedAt: "2030-01-01T00:00:15.000Z", queuedStatus: "queued",
  queuedLeaseOwnerId: null, queuedLeaseStartedAt: null, queuedLeaseExpiresAt: null, queuedLeaseVersion: 5,
  queuedRevision: 8, reclaimedAt: "2030-01-01T00:02:05.000Z",
}
const terminal = () => ({ applicationTaskId: "app-1", userId: "user-1", jobId: "job-1", sessionId: "session-1",
  fillTurnId: "turn-1", workerTaskId: "worker-task-1", approvalId: "approval-1", receiptId: "approval-1",
  constraintHash: "a".repeat(64), terminalState: "completed", attemptsMade: 1, attempts: 3 })

function client(overrides: { turn?: Record<string, unknown>; task?: Record<string, unknown>; attempt?: Record<string, unknown>;
  terminalRows?: Array<Record<string, unknown>> } = {}) {
  const calls: string[] = []
  const turn = { id: "turn-1", status: "queued", source: "user", executionMode: "canonical_task_graph", rootTaskId: "root-1",
    leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: 5, revision: 8, completedAt: null,
    notStopped: true, notPaused: true, notStoppedByReceipt: true, ...overrides.turn }
  const task = { id: "app-1", userId: "user-1", sessionId: "session-1", fillTurnId: "turn-1", fillTurnSessionId: "session-1",
    fillTurnUserId: "user-1", jobId: "job-1", workerTaskId: "worker-task-1", status: "submitted", checkpoint: "submission_verified",
    completedAt: new Date("2030-01-01T00:02:10.000Z"), error: null, question: null, jobStatus: "applied",
    workflowState: "submitted", appliedAt: new Date("2030-01-01T00:02:10.000Z"), url: "https://example.test/apply", ...overrides.task }
  const attempt = { id: "attempt-1", userId: "user-1", jobId: "job-1", receiptId: "approval-1", constraintHash: "a".repeat(64),
    artifactHash: "b".repeat(64), state: "submitted", responseRef: "application:app-1", errorCode: null, ...overrides.attempt }
  const proofs = overrides.terminalRows ?? [{ id: "terminal-1", actor: "worker", body: "Worker observed a final terminal submit delivery",
    data: terminal(), createdAt: new Date("2030-01-01T00:02:11.000Z") }]
  const query = vi.fn(async (sql: string) => {
    calls.push(sql)
    if (sql.includes("FROM \"agent_sessions\" AS session")) return { rows: [{ id: "session-1", userId: "user-1" }], rowCount: 1 }
    if (sql.includes("FROM \"agent_turns\" AS turn JOIN \"agent_sessions\"")) return { rows: [turn], rowCount: 1 }
    if (sql.includes("FROM \"application_tasks\" AS app JOIN \"Job\"")) return { rows: [task], rowCount: 1 }
    if (sql.includes("FROM \"submission_attempt\"")) return { rows: [attempt], rowCount: 1 }
    if (sql.includes("FROM \"application_task_events\"")) return { rows: proofs, rowCount: proofs.length }
    throw new Error("unexpected active reviewed Fill proof query")
  })
  return { client: { query } as unknown as PoolClient, query, calls }
}

describe("active reviewed Fill dispatch recovery", () => {
  it("bounds nominations to exact queued, submitted, terminal-observed candidates", async () => {
    const calls: string[] = []
    const client = { query: vi.fn(async (sql: string) => {
      calls.push(sql)
      if (sql === "BEGIN" || sql === "COMMIT") return { rows: [], rowCount: 0 }
      return { rows: [{ sessionId: "session-1", turnId: "turn-1" }, { sessionId: " ", turnId: "bad" }], rowCount: 2 }
    }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool

    await expect(listActiveReviewedFillDispatchNominations(pool, 12)).resolves.toEqual([{ sessionId: "session-1", turnId: "turn-1" }])
    expect(calls[1]).toContain('"status"=\'submitted\' AND app."checkpoint"=\'submission_verified\'')
    expect(calls[1]).toContain('"type"=\'submission_terminal_observed\'')
    expect(calls[1]).toContain("reclaim.\"payload\"->>'queuedLeaseVersion'")
    expect(calls[1]).toContain("LIMIT $2")
    expect(calls[1]).toContain(`terminal."data"->>'workerTaskId'=app."workerTaskId"`)
    await expect(listActiveReviewedFillDispatchNominations(pool, 0)).rejects.toThrow("scan limit must be positive")
  })

  it("revalidates owner, queued tuple, submitted task, exact attempt, and one closed successful terminal receipt", async () => {
    const fake = client()

    await expect(hasVerifiedActiveReviewedFillSubmission(fake.client, receipt)).resolves.toBe(true)
    expect(fake.calls.map(sql => sql.includes("FROM \"agent_sessions\"") ? "session"
      : sql.includes("FROM \"agent_turns\"") ? "turn" : sql.includes("FROM \"application_tasks\"") ? "task"
        : sql.includes("FROM \"submission_attempt\"") ? "attempt" : "terminal")).toEqual(["session", "turn", "task", "attempt", "terminal"])
    expect(fake.calls[1]).toContain('"leaseVersion"')
    expect(fake.calls[1]).toContain('"notStoppedByReceipt"')
    expect(fake.calls[2]).toContain('FOR SHARE OF app,job')
  })

  it("refuses drifted owner, queued tuple, submitted task, Job, and attempt", async () => {
    const cases = [
      { turn: { rootTaskId: "root-foreign" } }, { turn: { leaseVersion: 6 } }, { turn: { notPaused: false } },
      { task: { checkpoint: "form_filled" } }, { task: { jobStatus: "saved" } }, { attempt: { artifactHash: "c".repeat(64) } },
    ]
    for (const patch of cases) {
      const fake = client(patch)
      await expect(hasVerifiedActiveReviewedFillSubmission(fake.client, receipt)).resolves.toBe(false)
    }
  })

  it.each([
    ["missing terminal event", []],
    ["duplicate terminal event", [{ id: "a", actor: "worker", body: "Worker observed a final terminal submit delivery", data: terminal(), createdAt: new Date() },
      { id: "b", actor: "worker", body: "Worker observed a final terminal submit delivery", data: terminal(), createdAt: new Date() }]],
    ["open terminal data", [{ id: "a", actor: "worker", body: "Worker observed a final terminal submit delivery", data: { ...terminal(), extra: true }, createdAt: new Date() }]],
    ["failed terminal data", [{ id: "a", actor: "worker", body: "Worker observed a final terminal submit delivery", data: { ...terminal(), terminalState: "failed" }, createdAt: new Date() }]],
    ["foreign terminal identity", [{ id: "a", actor: "worker", body: "Worker observed a final terminal submit delivery", data: { ...terminal(), jobId: "job-other" }, createdAt: new Date() }]],
  ] as const)("refuses %s", async (_label, terminalRows) => {
    const fake = client({ terminalRows: [...terminalRows] })
    await expect(hasVerifiedActiveReviewedFillSubmission(fake.client, receipt)).resolves.toBe(false)
  })
})
