import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  withExactAttemptFence: vi.fn(),
  acquireSourceMaterialFence: vi.fn(),
  hasReviewedSubmissionEvidence: vi.fn(),
  readReviewedApplicationSubmitMaterial: vi.fn(),
}))
vi.mock("../queue/application-submit-fence.js", () => ({ withExactAttemptFence: mocks.withExactAttemptFence }))
vi.mock("./source-material-fence.js", () => ({ acquireSourceMaterialFence: mocks.acquireSourceMaterialFence }))
vi.mock("./reviewed-application-submit-material.js", () => ({
  hasReviewedSubmissionEvidence: mocks.hasReviewedSubmissionEvidence,
  readReviewedApplicationSubmitMaterial: mocks.readReviewedApplicationSubmitMaterial,
}))

import { recordActiveReviewedFillSubmitGeneration } from "./active-reviewed-fill-submit-generation.js"
import { inspectReviewedSubmissionRequestProof, withReviewedApplicationSubmitRequestFence } from "./reviewed-application-submit-request-fence.js"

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
const candidate = {
  sourceTurnId: "source-turn-1", rootTaskId: "root_1", turnOwnerId: "owner_1", turnLeaseVersion: 1,
  turnLeaseStartedAt: "2026-11-20T00:00:00.000Z", turnLeaseExpiresAt: "2026-11-20T00:05:00.000Z", turnRevision: 1,
  rootAttemptCount: 1, rootLeaseOwnerId: "owner_1", rootLeaseExpiresAt: "2026-11-20T00:05:00.000Z",
  fillerTaskId: "filler_1", fillerAttemptCount: 1,
}
const startEvent = {
  approvalId: scope.approvalId, applicationTaskId: scope.applicationTaskId, constraintHash: scope.constraintHash,
  executionId: scope.executionId, fillTurnId: scope.fillTurnId, jobId: scope.jobId, sessionId: scope.sessionId,
  userId: scope.userId, workerTaskId: scope.workerTaskId,
}

function fixture(options: {
  phase?: "marker" | "boundary"; inputs?: unknown[]; taskCheckpoint?: string; taskWorkerTaskId?: string | null; attempt?: typeof attempt | null;
  attempts?: typeof attempt[]; attemptReadError?: Error; approval?: typeof approval | null; approvals?: typeof approval[]; event?: unknown; events?: unknown[];
} = {}) {
  const phase = options.phase ?? "marker", inputs = options.inputs ?? [source(), source()]
  const boundaryEvent = options.event === undefined ? (phase === "marker" ? null : startEvent) : options.event
  const boundaryEvents = options.events ?? (boundaryEvent ? [boundaryEvent] : [])
  const calls: Array<{ sql: string; values?: unknown[] }> = []
  let sourceReads = 0
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values })
    if (sql.startsWith('INSERT INTO "application_task_events"')) {
      return { rows: [{ id: `evt_reviewed_submit_generation_${scope.executionId}` }], rowCount: 1 }
    }
    if (sql.includes('SELECT "input" FROM "agent_turns"')) {
      const input = inputs[Math.min(sourceReads++, inputs.length - 1)]
      return { rows: [{ input }], rowCount: 1 }
    }
    if (sql.includes('FROM "application_tasks"')) return { rows: [{ status: "filling", checkpoint: options.taskCheckpoint ?? (phase === "marker" ? "browser_active" : "submission_request_started"), workerTaskId: options.taskWorkerTaskId ?? scope.workerTaskId }], rowCount: 1 }
    if (sql.includes('FROM "submission_attempt"')) {
      if (options.attemptReadError) throw options.attemptReadError
      const rows = options.attempts ?? (options.attempt === null ? [] : [options.attempt ?? attempt])
      return { rows: rows.slice(0, 2), rowCount: Math.min(rows.length, 2) }
    }
    if (sql.includes('FROM "agent_approvals"')) {
      const rows = options.approvals ?? (options.approval === null ? [] : [options.approval ?? approval])
      return { rows: rows.slice(0, 2), rowCount: Math.min(rows.length, 2) }
    }
    if (sql.includes('FROM "application_task_events"')) {
      const events = boundaryEvents.filter(event => !sql.includes("data\"->>'approvalId'") || (event as Record<string, unknown>).approvalId === values?.[1])
      return { rows: events.slice(0, 2).map(data => ({ data })), rowCount: Math.min(events.length, 2) }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
  const client = { query } as never
  return { client, calls }
}

function resetMocks() {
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
    expect(calls.find(call => call.sql.includes('FROM "submission_attempt"'))?.sql).not.toMatch(/SELECT\s+"id",/)
    expect(calls.find(call => call.sql.includes('FROM "agent_approvals"'))?.sql).toContain("FOR UPDATE")
  })

  it("issues a v1 private capability only inside the callback and lets the exact writer consume it", async () => {
    resetMocks()
    const { client, calls } = fixture()
    const otherClient = { query: vi.fn() } as never
    let escapedProof: unknown
    const observed = await withReviewedApplicationSubmitRequestFence(client, scope, "marker", undefined,
      async (sourceTurnId, proof) => {
        escapedProof = proof
        const facts = inspectReviewedSubmissionRequestProof(proof, client, scope)
        return {
          sourceTurnId, facts,
          changedScope: inspectReviewedSubmissionRequestProof(proof, client, { ...scope, executionId: "other" }),
          otherClient: inspectReviewedSubmissionRequestProof(proof, otherClient, scope),
          forged: inspectReviewedSubmissionRequestProof({}, client, scope),
          forgedWrite: await recordActiveReviewedFillSubmitGeneration(client, scope, {}, candidate),
          recorded: await recordActiveReviewedFillSubmitGeneration(client, scope, proof, candidate),
        }
      }, { issueReviewedProof: true })

    const facts = {
      sourceTurnId: "source-turn-1", reservationId: "reservation_1", artifactHash: resourceHash,
      consumedAt: "2026-11-20T00:01:00.000Z",
    }
    expect(observed).toEqual({ kind: "current", sourceTurnId: "source-turn-1", value: {
      sourceTurnId: "source-turn-1", facts, changedScope: undefined, otherClient: undefined, forged: undefined,
      forgedWrite: false, recorded: true,
    } })
    expect(calls.filter(call => call.sql.startsWith('INSERT INTO "application_task_events"'))).toHaveLength(1)
    expect(inspectReviewedSubmissionRequestProof(escapedProof, client, scope)).toBeUndefined()
    await expect(recordActiveReviewedFillSubmitGeneration(client, scope, escapedProof, candidate)).resolves.toBe(false)
    expect(calls.filter(call => call.sql.startsWith('INSERT INTO "application_task_events"'))).toHaveLength(1)
    expect(calls.find(call => call.sql.includes('FROM "submission_attempt"'))?.sql).toMatch(/SELECT\s+"id",/)
  })

  it("requires reviewed facts and fails closed on a denied reservation read when issuance is requested", async () => {
    resetMocks()
    const work = vi.fn(async () => "sent")
    const legacy = fixture({ inputs: [{}, {}] })
    await expect(withReviewedApplicationSubmitRequestFence(
      legacy.client, scope, "marker", undefined, work, { issueReviewedProof: true },
    )).resolves.toEqual({ kind: "invalid" })
    expect(work).not.toHaveBeenCalled()

    resetMocks()
    const missingAttempt = fixture({ attempt: null })
    await expect(withReviewedApplicationSubmitRequestFence(
      missingAttempt.client, scope, "marker", undefined, work, { issueReviewedProof: true },
    )).resolves.toEqual({ kind: "invalid" })
    expect(work).not.toHaveBeenCalled()

    resetMocks()
    const denied = fixture({ attemptReadError: new Error("column privilege denied") })
    await expect(withReviewedApplicationSubmitRequestFence(
      denied.client, scope, "marker", undefined, work, { issueReviewedProof: true },
    )).rejects.toThrow("column privilege denied")
    expect(work).not.toHaveBeenCalled()
  })

  it("never issues a marker proof from the later request boundary", async () => {
    resetMocks()
    const { client, calls } = fixture({ phase: "boundary" })
    const work = vi.fn()
    await expect(withReviewedApplicationSubmitRequestFence(client, scope, "boundary", "source-turn-1", work,
      { issueReviewedProof: true })).resolves.toEqual({ kind: "invalid" })
    expect(work).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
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
    const test = fixture({ event: { ...startEvent, approvalId: "prior-approval" } })

    await expect(withReviewedApplicationSubmitRequestFence(test.client, scope, "marker", undefined, async sourceTurnId => sourceTurnId))
      .resolves.toEqual({ kind: "current", value: "source-turn-1", sourceTurnId: "source-turn-1" })

    const starts = test.calls.find(call => call.sql.includes('FROM "application_task_events"'))
    expect(starts?.sql).toContain("data\"->>'approvalId'=$2")
    expect(starts?.values).toEqual([scope.applicationTaskId, scope.approvalId])
  })
})
