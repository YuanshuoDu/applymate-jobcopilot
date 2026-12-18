import { createHash } from "node:crypto"
import type { ApplyTaskPayload } from "@jobcopilot/shared"
import { DelayedError, UnrecoverableError, type Job } from "bullmq"
import type { Pool } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  claimCompletedFillBrowser, createCompletedFillAdmission, createCompletedFillJobProcessor, takeConfirmedCompletedFillBrowserClaim,
  takeConfirmedCompletedFillClaimForSettlement, type ConfirmedCompletedFillBrowserClaim,
} from "./application-completed-fill-admission.js"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { readCompletedFillSubmitReservationScope } from "../db/reviewed-application-submit-material.js"
import { LEGACY_SUBMIT_DISPATCH_TOPIC } from "../db/completed-fill-dispatch-intent.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"

const mocks = vi.hoisted(() => {
  const client = { query: vi.fn(), release: vi.fn() }
  const pool = { connect: vi.fn(async () => client) }
  return {
    client, pool, getPool: vi.fn(() => pool), inspect: vi.fn(), inspectPostClaim: vi.fn(),
    approval: vi.fn(), material: vi.fn(), isUserActive: vi.fn(), evaluate: vi.fn(), rateLimit: vi.fn(),
  }
})
vi.mock("../db/apply-results.js", () => ({ getPool: mocks.getPool }))
vi.mock("../db/application-task-state.js", () => ({ isUserActive: mocks.isUserActive }))
vi.mock("../db/reviewed-application-submit-pre-arm.js", () => ({
  inspectQueuedReviewedSubmissionReadiness: mocks.inspect,
  inspectApprovedReviewedSubmissionStart: mocks.inspectPostClaim,
}))
vi.mock("../runtime/approval/pg-store.js", () => ({
  createPgApprovalStore: () => ({ inspectSubmissionInTransaction: mocks.approval }),
}))
vi.mock("../db/reviewed-application-submit-material.js", async () => {
  const actual = await vi.importActual<typeof import("../db/reviewed-application-submit-material.js")>("../db/reviewed-application-submit-material.js")
  return { ...actual, readReviewedApplicationSubmitMaterial: mocks.material }
})
vi.mock("./unattended-apply-control.js", () => ({ evaluateUnattendedApplyControl: mocks.evaluate }))
vi.mock("../rate-limit.js", () => ({ checkRateLimit: mocks.rateLimit }))

const ownerToken = "bull-worker-lock-token"
const identity = {
  userId: "owner", sessionId: "session", jobId: "job", applicationTaskId: "task",
  fillTurnId: "fill", receiptId: "approval", constraintHash: "a".repeat(64),
}
const digest = createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.receiptId])).digest("hex")
const target: SubmitOutboxIntent = {
  ...identity, workerTaskId: `apply-submit-${digest}`,
  submitPayload: {
    ...identity, operation: "submit",
    applyUrl: "https://boards.greenhouse.io/example-reviewed-native/jobs/1",
    personaId: "server-side", resumePath: "",
  },
}
const unavailable = { name: "UnrecoverableError", message: "completed_fill_admission_unavailable" }

function bind() {
  const pool = mocks.pool as unknown as Pool
  const onReady = vi.fn<Parameters<typeof createCompletedFillAdmission>[0]["onReady"]>().mockResolvedValue(undefined)
  const isQueuePaused = vi.fn<() => Promise<boolean>>().mockResolvedValue(false)
  const admission = createCompletedFillAdmission({ target, pool, onReady })
  const processor = createCompletedFillJobProcessor(admission, isQueuePaused)
  const moveToDelayed = vi.fn<Job<ApplyTaskPayload>["moveToDelayed"]>().mockResolvedValue(undefined)
  const job = {
    id: target.workerTaskId, data: { ...target.submitPayload }, token: ownerToken, attemptsMade: 0, attemptsStarted: 1,
    opts: { attempts: 3, backoff: { type: "exponential", delay: 60_000 } }, moveToDelayed,
  } satisfies Pick<Job<ApplyTaskPayload>, "id" | "data" | "token" | "attemptsMade" | "attemptsStarted" | "opts" | "moveToDelayed">
  const run = (token?: string, override: Partial<Job<ApplyTaskPayload>> = {}, signal?: AbortSignal) =>
    processor({ ...job, ...override } as unknown as Job<ApplyTaskPayload>, token, signal)
  return { onReady, isQueuePaused, admission, job, moveToDelayed, processor, run }
}

function queryResult(sql: string) {
  return { command: sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" ? sql : "SELECT 1",
    rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.client.query.mockImplementation(async (sql: string) => queryResult(sql))
  mocks.isUserActive.mockResolvedValue(true)
  mocks.evaluate.mockResolvedValue({ allowed: true, flow: "greenhouse" })
  mocks.rateLimit.mockResolvedValue({ allowed: true })
  mocks.pool.connect.mockReset().mockResolvedValue(mocks.client)
  mocks.inspect.mockReset().mockResolvedValue({ kind: "ready" })
  mocks.inspectPostClaim.mockReset()
  mocks.approval.mockReset()
  mocks.material.mockReset()
})

describe("private completed Fill admission", () => {
  it("hands off the same exact scope after same-client readiness and a committed binding read", async () => {
    const { run, onReady } = bind()
    await run(ownerToken)
    const scope = onReady.mock.calls[0]?.[0]
    expect(scope).toEqual({
      userId: identity.userId, sessionId: identity.sessionId, jobId: identity.jobId, applicationTaskId: identity.applicationTaskId,
      fillTurnId: identity.fillTurnId, turnId: identity.fillTurnId, approvalId: identity.receiptId, constraintHash: identity.constraintHash,
      workerTaskId: target.workerTaskId, executionId: expect.any(String),
    })
    expect(Object.isFrozen(scope)).toBe(true)
    expect(await claimCompletedFillBrowser(scope!)).toBeNull()
    expect(mocks.pool.connect).toHaveBeenCalledOnce()
    expect(mocks.client.query).toHaveBeenNthCalledWith(1, "BEGIN")
    expect(mocks.client.query).toHaveBeenNthCalledWith(2, "SELECT set_config($1, $2, true)", ["app.user_id", identity.userId])
    expect(mocks.inspect).toHaveBeenCalledExactlyOnceWith(mocks.pool, mocks.client, scope)
    const delivery = mocks.client.query.mock.calls.find(([sql]) => sql.includes('outbox."payload" = $6::jsonb'))
    expect(delivery).toEqual([expect.stringContaining('outbox."payload" = $6::jsonb'), [
      identity.jobId, identity.userId, target.submitPayload.applyUrl, identity.sessionId, target.workerTaskId, JSON.stringify(target),
      `application-submit-outbox-${digest}`, `application-submit:${digest}`, LEGACY_SUBMIT_DISPATCH_TOPIC,
    ]])
    expect(mocks.client.query).toHaveBeenNthCalledWith(4, "COMMIT")
    expect(mocks.client.release.mock.invocationCallOrder[0]).toBeLessThan(onReady.mock.invocationCallOrder[0]!)
    const queryCalls = mocks.client.query.mock.invocationCallOrder
    expect(queryCalls[1]).toBeLessThan(mocks.inspect.mock.invocationCallOrder[0]!)
    expect(mocks.inspect.mock.invocationCallOrder[0]).toBeLessThan(queryCalls[2]!)
    expect(mocks.isUserActive).toHaveBeenCalledExactlyOnceWith(mocks.pool, identity.userId)
    expect(mocks.evaluate).toHaveBeenCalledExactlyOnceWith(mocks.pool, target.submitPayload.applyUrl, identity.userId)
    expect(mocks.rateLimit).toHaveBeenCalledExactlyOnceWith(identity.userId, "boards.greenhouse.io")
  })

  it("accepts only the registered admission object and requires its handler", async () => {
    const { admission, job, onReady, isQueuePaused } = bind()
    const forged = { ...admission }
    const incomplete = createCompletedFillAdmission({ target, pool: mocks.pool as unknown as Pool, onReady: undefined as never })
    for (const candidate of [forged, incomplete]) {
      const processor = createCompletedFillJobProcessor(candidate, isQueuePaused)
      await expect(processor(job as unknown as Job<ApplyTaskPayload>, ownerToken)).rejects.toMatchObject(unavailable)
    }
    expect(onReady).not.toHaveBeenCalled()
    expect(mocks.getPool).not.toHaveBeenCalled()
  })

  it.each([
    { userId: "foreign-owner" }, { sessionId: "foreign-session" }, { applicationTaskId: "foreign-task" },
    { jobId: "foreign-job" }, { fillTurnId: "foreign-fill" }, { receiptId: "foreign-approval" },
    { constraintHash: "b".repeat(64) }, { resumePath: "/foreign-resume.pdf" }, { coverLetterPath: "/extra-letter" },
    { applyUrl: "https://boards.greenhouse.io/foreign/job" }, { dryRun: true },
  ])("rejects a changed Bull payload %j before opening a proof transaction", async change => {
    const { run, onReady } = bind()
    await expect(run(ownerToken, { data: { ...target.submitPayload, ...change } })).rejects.toMatchObject(unavailable)
    expect(mocks.getPool).not.toHaveBeenCalled()
    expect(onReady).not.toHaveBeenCalled()
  })

  it("rejects another Bull job even with the same submit payload", async () => {
    const { run, onReady } = bind()
    await expect(run(ownerToken, { id: "another-delivery" })).rejects.toMatchObject(unavailable)
    expect(mocks.getPool).not.toHaveBeenCalled()
    expect(onReady).not.toHaveBeenCalled()
  })

  it("snapshots the target before later mutation by its owner", async () => {
    const original = { ...target, submitPayload: { ...target.submitPayload } }
    const onReady = vi.fn().mockResolvedValue(undefined)
    const admission = createCompletedFillAdmission({ target: original, pool: mocks.pool as unknown as Pool, onReady })
    Object.assign(original.submitPayload, { receiptId: "changed-approval", applyUrl: "https://unrelated.invalid" })
    Object.assign(original, { workerTaskId: "different-job" })
    const { job } = bind()
    await expect(createCompletedFillJobProcessor(admission, async () => false)(
      job as unknown as Job<ApplyTaskPayload>, ownerToken,
    )).resolves.toBeUndefined()
    expect(onReady).toHaveBeenCalledOnce()
  })

  it.each(["proof unavailable", "proof exception", "different persisted delivery", "ambiguous transaction commit"] as const)(
    "prevents handoff and delay on %s",
    async fault => {
      if (fault === "proof unavailable") mocks.inspect.mockResolvedValueOnce({ kind: "unavailable" })
      if (fault === "proof exception") mocks.inspect.mockRejectedValueOnce(new Error("fixture-read-detail"))
      if (fault === "different persisted delivery" || fault === "ambiguous transaction commit") {
        mocks.client.query.mockImplementation(async (sql: string) => {
          if (fault === "ambiguous transaction commit" && sql === "COMMIT") throw new Error("fixture-commit-detail")
          return fault === "different persisted delivery" && sql.includes('outbox."payload"')
            ? { rows: [{ exact: false }] } : queryResult(sql)
        })
      }
      const { run, onReady, moveToDelayed } = bind()
      await expect(run(ownerToken)).rejects.toMatchObject(unavailable)
      expect(onReady).not.toHaveBeenCalled()
      expect(moveToDelayed).not.toHaveBeenCalled()
      expect(mocks.rateLimit).not.toHaveBeenCalled()
      expect(mocks.client.release).toHaveBeenCalledOnce()
      if (fault === "proof exception" || fault === "ambiguous transaction commit") {
        expect(mocks.client.query).toHaveBeenCalledWith("ROLLBACK")
      }
    },
  )

  it.each(["queue paused", "account inactive", "unattended policy denied", "rate limited"] as const)(
    "prevents handoff when %s", async fault => {
      const { run, onReady, moveToDelayed, isQueuePaused } = bind()
      if (fault === "queue paused") isQueuePaused.mockResolvedValueOnce(true)
      if (fault === "account inactive") mocks.isUserActive.mockResolvedValueOnce(false)
      if (fault === "unattended policy denied") mocks.evaluate.mockResolvedValueOnce({ allowed: false })
      if (fault === "rate limited") mocks.rateLimit.mockResolvedValueOnce({ allowed: false })
      await expect(run(ownerToken)).rejects.toMatchObject(unavailable)
      expect(onReady).not.toHaveBeenCalled()
      expect(moveToDelayed).not.toHaveBeenCalled()
    },
  )

  it("consumes the in-process handoff once even when its handler fails", async () => {
    const { run, onReady } = bind()
    onReady.mockRejectedValueOnce(new Error("fixture-handoff-detail"))
    await expect(run(ownerToken)).rejects.toMatchObject({ name: "UnrecoverableError", message: "completed_fill_handoff_failed" })
    await expect(run(ownerToken)).rejects.toMatchObject(unavailable)
    expect(onReady).toHaveBeenCalledOnce()
  })
})

describe("finished Fill queue deferral", () => {
  beforeEach(() => { mocks.inspect.mockResolvedValue({ kind: "not_ready" }) })

  it("moves only the exact Bull job using its processor token and existing backoff", async () => {
    const { run, onReady, moveToDelayed } = bind()
    const before = Date.now()
    await expect(run(ownerToken)).rejects.toBeInstanceOf(DelayedError)
    const [moveAt, token] = moveToDelayed.mock.calls[0]!
    expect(moveToDelayed).toHaveBeenCalledOnce()
    expect(moveAt).toBeGreaterThanOrEqual(before + 60_000)
    expect(moveAt).toBeLessThanOrEqual(Date.now() + 60_000)
    expect(token).toBe(ownerToken)
    expect(onReady).not.toHaveBeenCalled()
    expect(mocks.rateLimit).not.toHaveBeenCalled()
    expect(mocks.client.release.mock.invocationCallOrder[0]).toBeLessThan(moveToDelayed.mock.invocationCallOrder[0]!)
  })

  it.each<[string, string | undefined, Partial<Job<ApplyTaskPayload>>]>([
    ["processor token missing", undefined, {}],
    ["wrong processor token", "unrelated-token", {}],
    ["unlocked token sentinel", "0", { token: "0" }],
    ["start counter exhausted despite no consumed failures", ownerToken, { attemptsStarted: 3 }],
    ["malformed counters", ownerToken, { attemptsStarted: Number.NaN }],
    ["unconfirmed attempt budget", ownerToken, { opts: { backoff: 500 } }],
    ["unconfirmed delay", ownerToken, { opts: { attempts: 3 } }],
  ])("declines the unfinished job when %s", async (_label, token, override) => {
    const { run, onReady, moveToDelayed } = bind()
    await expect(run(token, override)).rejects.toMatchObject(unavailable)
    expect(moveToDelayed).not.toHaveBeenCalled()
    expect(onReady).not.toHaveBeenCalled()
  })

  it("reports denial when BullMQ rejects the exact move and never simulates a successful delay", async () => {
    const { run, onReady, moveToDelayed } = bind()
    moveToDelayed.mockRejectedValueOnce(new Error("lock lost"))
    await expect(run(ownerToken)).rejects.toBeInstanceOf(UnrecoverableError)
    expect(moveToDelayed).toHaveBeenCalledOnce()
    expect(onReady).not.toHaveBeenCalled()
  })
})

const stagedFailure = { name: "UnrecoverableError", message: "completed_fill_handoff_failed" }
type ClaimFault = "unfinished" | "stale outbox" | "changed destination" | "superseded owner" | "wrong approval"
  | "wrong Job" | "post-claim evidence" | "unknown commit" | "rolled back commit"

async function atomicClaim(fault?: ClaimFault) {
  const test = bind()
  const client = { query: vi.fn(), release: vi.fn() }
  const exactPreArm = await vi.importActual<typeof import("../db/reviewed-application-submit-pre-arm.js")>("../db/reviewed-application-submit-pre-arm.js")
  mocks.pool.connect.mockResolvedValueOnce(mocks.client).mockResolvedValueOnce(client)
  mocks.inspect.mockResolvedValueOnce({ kind: "ready" }).mockImplementation(exactPreArm.inspectQueuedReviewedSubmissionReadiness)
  mocks.inspectPostClaim.mockImplementation(exactPreArm.inspectApprovedReviewedSubmissionStart)
  const resourceHash = "c".repeat(64)
  mocks.approval.mockResolvedValue({
    status: "approved", consumedAt: null, type: "submit_application", decidedAt: "2000-01-01T00:00:00.000Z",
    scope: { toolCallId: `application-submit:${identity.applicationTaskId}`, resourceHash, expiresAt: "2099-01-01T00:00:00.000Z" },
    payload: { applicationTaskId: identity.applicationTaskId, jobId: identity.jobId },
  })
  mocks.material.mockImplementation(async () => pendingWrites.workflow === "submitting" && fault === "post-claim evidence"
    ? null : { reviewedCoverLetter: "Synthetic approved cover letter", artifactHash: resourceHash })

  let persisted = { checkpoint: "submission_authorized", workflow: "queued" }
  let pendingWrites = { ...persisted }
  const owner = {
    sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, fillTurnSessionId: identity.sessionId, fillTurnUserId: identity.userId,
  }
  const completedAt = new Date("2000-01-01T00:01:00Z")
  const terminalKey = `turn:${identity.fillTurnId}:event:turn-completed`
  const terminal = {
    id: terminalKey, idempotencyKey: terminalKey, type: "turn.completed", actor: "orchestrator", taskId: "root",
    itemId: "final-item", correlationId: "final-step",
    payload: { turnId: identity.fillTurnId, taskId: "root", finalItemId: "final-item",
      usage: { inputTokens: 1, outputTokens: 2, estimatedCostUsd: 0 } },
  }
  const outbox = {
    id: `application-submit-outbox-${digest}`, topic: "application.submit.dispatch",
    aggregateId: identity.sessionId, idempotencyKey: `application-submit:${digest}`, payload: target,
  }
  client.query.mockImplementation(async (sql: string, args: unknown[] = []) => {
    const result = (rows: unknown[] = [], command?: string) => ({ rows, rowCount: rows.length, command })
    if (sql === "BEGIN") {
      pendingWrites = { ...persisted }
      return result([], "BEGIN")
    }
    if (sql === "COMMIT") {
      if (fault === "rolled back commit") {
        pendingWrites = { ...persisted }
        return result([], "ROLLBACK")
      }
      persisted = { ...pendingWrites }
      if (fault === "unknown commit") throw new Error("Synthetic transport lost COMMIT response")
      return result([], "COMMIT")
    }
    if (sql === "ROLLBACK") {
      pendingWrites = { ...persisted }
      return result([], "ROLLBACK")
    }
    if (sql.startsWith("SELECT set_config")) return result()
    if (sql.includes("pg_current_xact_id")) return result([{ transaction_id: "17" }])
    if (sql.startsWith('SELECT "input" FROM "agent_turns"')) return result([{ input: {
      reviewedApplicationMaterialSource: { schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: "source" },
    } }])
    if (sql.startsWith('SELECT "id" FROM "agent_sessions"')) return result([{ id: identity.sessionId }])
    if (sql.startsWith('SELECT "id" FROM "agent_turns"')) return result([{ id: identity.fillTurnId }])
    if (sql.includes('FROM "sub_agent_tasks" AS filler')) return result([{ id: "filler" }])
    if (sql.startsWith('SELECT "sessionId", "fillTurnId"')) {
      return result([fault === "superseded owner" ? { ...owner, fillTurnId: "successor" } : owner])
    }
    if (sql.startsWith('SELECT 1 FROM "agent_approvals"')) {
      return result(fault === "wrong approval" ? [] : [{ approved: true }])
    }
    if (sql.startsWith('UPDATE "application_tasks"')) {
      pendingWrites.checkpoint = "browser_active"
      return result([{ id: identity.applicationTaskId }])
    }
    if (sql.startsWith('UPDATE "Job"')) {
      if (fault === "wrong Job") return result()
      pendingWrites.workflow = "submitting"
      return result([{ id: identity.jobId }])
    }
    if (sql.includes('outbox."payload"')) {
      expect(args).toEqual([identity.jobId, identity.userId, target.submitPayload.applyUrl, identity.sessionId,
        target.workerTaskId, JSON.stringify(target), `application-submit-outbox-${digest}`,
        `application-submit:${digest}`, LEGACY_SUBMIT_DISPATCH_TOPIC])
      return result([{ exact: fault !== "changed destination" }])
    }
    if (sql.includes('FROM "agent_outbox"')) return result(fault === "stale outbox" ? [] : [outbox])
    if (sql.includes('FROM "application_tasks"')) return result([{
      workerTaskId: target.workerTaskId, status: "filling", checkpoint: pendingWrites.checkpoint,
    }])
    if (sql.includes('FROM "Job"')) return result([{ id: identity.jobId, status: "saved", workflowState: pendingWrites.workflow }])
    if (sql.includes('AS "sessionStatus"')) return result([fault === "unfinished"
      ? { sessionStatus: "running", turnStatus: "in_progress", completedAt: null }
      : { sessionStatus: "running", turnStatus: "completed", completedAt }])
    if (sql.startsWith('SELECT "status" FROM "agent_sessions"')) return result([{ status: "running" }])
    if (sql.startsWith('SELECT "status", "rootTaskId"')) return result([{
      status: "completed", rootTaskId: "root", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: 1, revision: 6, completedAt,
    }])
    if (sql.includes("'turn.completed', 'turn.failed', 'turn.interrupted'")) return result(fault === "unfinished" ? [] : [terminal])
    if (sql.includes('FROM "agent_items"')) return result([{ id: "final-item", stepId: "final-step" }])
    if (sql.includes('AS "uniqueIntent"')) return result([{ uniqueIntent: true, exactIntent: true }])
    if (sql.includes('FROM "submission_attempt"') || sql.includes('FROM "application_task_events"')) return result()
    throw new Error(`Unexpected staged claim query ${sql}`)
  })
  return { ...test, client, persisted: () => persisted, pending: () => pendingWrites }
}

describe("atomic completed Fill browser claim", () => {
  it("reuses one exact claim and the same tenant client for queued, destination and post-claim proofs", async () => {
    const test = await atomicClaim()
    const worker = new AbortController()
    const originalJob = test.job as unknown as Job<ApplyTaskPayload>
    const handedOff: Array<NonNullable<ReturnType<typeof takeConfirmedCompletedFillBrowserClaim>>> = []
    test.onReady.mockImplementationOnce(async scope => {
      expect(await claimCompletedFillBrowser({ ...scope })).toBeNull()
      const inFlight = claimCompletedFillBrowser(scope)
      expect(await claimCompletedFillBrowser(scope)).toBeNull()
      const claim = await inFlight
      assertConfirmed(claim)
      expect(JSON.stringify(claim)).toBe("{}")
      expect(takeConfirmedCompletedFillBrowserClaim({ ...claim })).toBeNull()
      expect(takeConfirmedCompletedFillClaimForSettlement(claim, scope)).toBeNull()
      const handoff = takeConfirmedCompletedFillBrowserClaim(claim)
      expect(handoff?.scope).toBe(scope)
      expect(handoff?.scope.executionId).toBe(scope.executionId)
      expect(handoff?.job).toBe(originalJob)
      expect(handoff?.isQueuePaused).toBe(test.isQueuePaused)
      expect(handoff?.workerSignal).toBe(worker.signal)
      expect(handoff?.isCurrent()).toBe(true)
      handedOff.push(handoff!)
      expect(handoff?.completedFillBinding).toBe(mocks.inspectPostClaim.mock.calls[0]?.[3])
      expect(readCompletedFillSubmitReservationScope(handoff!.completedFillBinding, scope)).toEqual(scope)
      expect(handoff?.submitPayload).toEqual(target.submitPayload)
      expect(Object.isFrozen(handoff?.submitPayload)).toBe(true)
      expect(takeConfirmedCompletedFillBrowserClaim(claim)).toBeNull()
      expect(test.client.release).toHaveBeenCalledOnce()
      expect(test.persisted()).toEqual({ checkpoint: "browser_active", workflow: "submitting" })
    })
    await expect(test.processor(originalJob, ownerToken, worker.signal)).resolves.toBeUndefined()
    expect(handedOff[0]?.isCurrent()).toBe(false)
    const originalScope = test.onReady.mock.calls[0]?.[0]
    expect(mocks.pool.connect).toHaveBeenCalledTimes(2)
    expect(mocks.inspect).toHaveBeenNthCalledWith(2, mocks.pool, test.client, originalScope)
    expect(mocks.inspectPostClaim).toHaveBeenCalledExactlyOnceWith(mocks.pool, test.client, originalScope, expect.any(Object))
    expect(mocks.material).toHaveBeenCalledTimes(2)
    expect(mocks.material.mock.calls.every(([input]) => input.client === test.client)).toBe(true)
    const calls = test.client.query.mock.calls.map(([sql]) => String(sql))
    const boundaries = ["BEGIN", "SELECT set_config", "pg_advisory_xact_lock", 'SELECT "id" FROM "agent_sessions"',
      'SELECT "id" FROM "agent_turns"', 'FROM "sub_agent_tasks" AS filler', 'SELECT "sessionId", "fillTurnId"',
      'SELECT "id" FROM "Job"', 'outbox."payload"', 'SELECT 1 FROM "agent_approvals"', 'UPDATE "application_tasks"',
      'UPDATE "Job"', "COMMIT"].map(fragment => calls.findIndex(sql => sql.includes(fragment)))
    expect(boundaries.every((position, index) => position > (boundaries[index - 1] ?? -1))).toBe(true)
    const jobWrite = calls.findIndex(sql => sql.startsWith('UPDATE "Job"'))
    expect(test.client.query.mock.invocationCallOrder[jobWrite]).toBeLessThan(mocks.inspectPostClaim.mock.invocationCallOrder[0]!)
    expect(mocks.inspectPostClaim.mock.invocationCallOrder[0]).toBeLessThan(test.client.query.mock.invocationCallOrder[calls.indexOf("COMMIT")]!)
    expect(calls.filter(sql => sql.startsWith('UPDATE "application_tasks"'))).toHaveLength(1)
    expect(calls.filter(sql => sql.startsWith('UPDATE "Job"'))).toHaveLength(1)
  })

  it.each([
    "unfinished", "stale outbox", "changed destination", "superseded owner", "wrong approval", "wrong Job", "post-claim evidence",
  ] satisfies ClaimFault[])("closes and rolls back when the staged transaction observes %s", async fault => {
    const test = await atomicClaim(fault)
    const claims: Array<ConfirmedCompletedFillBrowserClaim | null> = []
    test.onReady.mockImplementationOnce(async scope => {
      claims.push(await claimCompletedFillBrowser(scope), await claimCompletedFillBrowser(scope))
    })
    await expect(test.run(ownerToken)).rejects.toMatchObject(stagedFailure)
    expect(claims).toEqual([null, null])
    expect(test.client.query).toHaveBeenCalledWith("ROLLBACK")
    expect(test.client.query).not.toHaveBeenCalledWith("COMMIT")
    expect(test.persisted()).toEqual({ checkpoint: "submission_authorized", workflow: "queued" })
    expect(test.pending()).toEqual(test.persisted())
    expect(test.moveToDelayed).not.toHaveBeenCalled()
    const writes = test.client.query.mock.calls.filter(([sql]) => String(sql).startsWith("UPDATE"))
    expect(writes).toHaveLength(fault === "post-claim evidence" || fault === "wrong Job" ? 2 : 0)
    expect(mocks.inspectPostClaim).toHaveBeenCalledTimes(fault === "post-claim evidence" ? 1 : 0)
  })

  it.each(["unknown commit", "rolled back commit"] satisfies ClaimFault[])("withholds the claim and retires the client after %s", async fault => {
    const test = await atomicClaim(fault)
    const claims: Array<ConfirmedCompletedFillBrowserClaim | null> = []
    test.onReady.mockImplementationOnce(async scope => {
      claims.push(await claimCompletedFillBrowser(scope), await claimCompletedFillBrowser(scope))
    })
    await expect(test.run(ownerToken)).rejects.toMatchObject(stagedFailure)
    expect(claims).toEqual([null, null])
    expect(test.client.query).toHaveBeenCalledWith("COMMIT")
    expect(test.client.release).toHaveBeenCalledExactlyOnceWith(true)
    expect(mocks.pool.connect).toHaveBeenCalledTimes(2)
    expect(test.persisted().workflow).toBe(fault === "unknown commit" ? "submitting" : "queued")
    expect(test.moveToDelayed).not.toHaveBeenCalled()
  })

  it("transfers only the exact settlement proof when cancellation follows confirmed COMMIT", async () => {
    const controller = new AbortController()
    const test = await atomicClaim()
    test.client.release.mockImplementationOnce(() => {
      expect(test.persisted().workflow).toBe("submitting")
      controller.abort()
    })
    test.onReady.mockImplementationOnce(async scope => {
      const confirmed = await claimCompletedFillBrowser(scope)
      assertConfirmed(confirmed)
      expect(await claimCompletedFillBrowser(scope)).toBeNull()
      expect(takeConfirmedCompletedFillBrowserClaim(confirmed)).toBeNull()
      expect(takeConfirmedCompletedFillClaimForSettlement({ ...confirmed }, scope)).toBeNull()
      expect(takeConfirmedCompletedFillClaimForSettlement(confirmed, { ...scope })).toBeNull()
      const proof = takeConfirmedCompletedFillClaimForSettlement(confirmed, scope)
      expect(proof).toEqual({ scope, completedFillBinding: mocks.inspectPostClaim.mock.calls[0]?.[3], completedFillLedger: null, pool: mocks.pool })
      expect(proof?.scope).toBe(scope)
      expect(proof?.completedFillBinding).toBe(mocks.inspectPostClaim.mock.calls[0]?.[3])
      expect(Object.isFrozen(proof)).toBe(true)
      expect(takeConfirmedCompletedFillBrowserClaim(confirmed)).toBeNull()
      expect(takeConfirmedCompletedFillClaimForSettlement(confirmed, scope)).toBeNull()
    })
    await expect(test.run(ownerToken, {}, controller.signal)).resolves.toBeUndefined()
    expect(test.client.query).not.toHaveBeenCalledWith("ROLLBACK")
    expect(test.client.release).toHaveBeenCalledExactlyOnceWith(undefined)
  })

  it("keeps a confirmed drifted claim closed to the browser after the original delivery is restored", async () => {
    const test = await atomicClaim()
    const delivery = { ...test.job.data }
    test.client.release.mockImplementationOnce(() => { delivery.resumePath = "/different-resume" })
    test.onReady.mockImplementationOnce(async scope => {
      const confirmed = await claimCompletedFillBrowser(scope)
      assertConfirmed(confirmed)
      delivery.resumePath = target.submitPayload.resumePath
      expect(takeConfirmedCompletedFillBrowserClaim(confirmed)).toBeNull()
      expect(takeConfirmedCompletedFillClaimForSettlement(confirmed, scope)).toMatchObject({ scope })
    })
    await expect(test.run(ownerToken, { data: delivery })).resolves.toBeUndefined()
    expect(test.persisted().workflow).toBe("submitting")
  })

  it("closes on a changed Bull payload and revokes an unclaimed scope when the handler returns", async () => {
    const test = await atomicClaim()
    const delivery = { ...test.job.data }
    let observed: Readonly<ApplicationSubmissionStartScope> | undefined
    let claim: ConfirmedCompletedFillBrowserClaim | null | undefined
    test.onReady.mockImplementationOnce(async scope => {
      observed = scope
      delivery.resumePath = "/different-resume"
      claim = await claimCompletedFillBrowser(scope)
    })
    await expect(test.run(ownerToken, { data: delivery })).rejects.toMatchObject(stagedFailure)
    expect(claim).toBeNull()
    expect(await claimCompletedFillBrowser(observed!)).toBeNull()
    expect(mocks.pool.connect).toHaveBeenCalledOnce()
    expect(test.client.query).not.toHaveBeenCalled()
  })

  it("mints no capability when COMMIT resolves after the original handler has closed", async () => {
    const test = await atomicClaim()
    let observeCommit!: () => void
    let finishCommit!: () => void
    const observed = new Promise<void>(resolve => { observeCommit = resolve })
    const release = new Promise<void>(resolve => { finishCommit = resolve })
    const originalQuery = test.client.query.getMockImplementation()!
    test.client.query.mockImplementation(async (sql: string, values?: unknown[]) => {
      if (sql === "COMMIT") { observeCommit(); await release }
      return originalQuery(sql, values)
    })
    let committing: Promise<ConfirmedCompletedFillBrowserClaim | null> | undefined
    test.onReady.mockImplementationOnce(async scope => {
      committing = claimCompletedFillBrowser(scope)
      await observed
    })
    try {
      await expect(test.run(ownerToken)).rejects.toMatchObject(stagedFailure)
    } finally { finishCommit() }
    await expect(committing).resolves.toBeNull()
    expect(test.persisted().workflow).toBe("submitting")
  })

  it("closes browser take on caller cancellation and revokes settlement after the handler returns", async () => {
    const test = await atomicClaim()
    let confirmed: ConfirmedCompletedFillBrowserClaim | null | undefined
    let taken: ReturnType<typeof takeConfirmedCompletedFillBrowserClaim> | undefined
    let repeated: ConfirmedCompletedFillBrowserClaim | null | undefined
    test.onReady.mockImplementationOnce(async scope => {
      const controller = new AbortController()
      confirmed = await claimCompletedFillBrowser(scope, controller.signal)
      controller.abort()
      if (confirmed) taken = takeConfirmedCompletedFillBrowserClaim(confirmed)
      repeated = await claimCompletedFillBrowser(scope)
    })
    await expect(test.run(ownerToken)).rejects.toMatchObject(stagedFailure)
    expect(confirmed).toEqual({})
    expect(taken).toBeNull()
    expect(repeated).toBeNull()
    const scope = test.onReady.mock.calls[0]![0]
    expect(takeConfirmedCompletedFillClaimForSettlement(confirmed!, scope)).toBeNull()
    expect(takeConfirmedCompletedFillBrowserClaim(confirmed!)).toBeNull()
    expect(test.persisted().workflow).toBe("submitting")
  })
})

function assertConfirmed(claim: ConfirmedCompletedFillBrowserClaim | null): asserts claim is ConfirmedCompletedFillBrowserClaim {
  expect(claim).not.toBeNull()
}
