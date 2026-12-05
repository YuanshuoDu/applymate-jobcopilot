import { createHash } from "node:crypto"
import type { ApplyTaskPayload } from "@jobcopilot/shared"
import { createCompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import { DelayedError, UnrecoverableError, type Job } from "bullmq"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { consumeCompletedFillClaimFailure, consumeCompletedFillClaimHandoff, createCompletedFillAdmission, createCompletedFillJobProcessor, renewCompletedFillJobLease, revokeCompletedFillAdmission } from "./application-completed-fill-admission.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"

const mocks = vi.hoisted(() => {
  const client = { query: vi.fn(), release: vi.fn() }
  const pool = { connect: vi.fn(async () => client) }
  return {
    client, pool, getPool: vi.fn(() => pool), inspect: vi.fn(), claim: vi.fn(), claimFailure: vi.fn(),
    isUserActive: vi.fn(), evaluate: vi.fn(), rateLimit: vi.fn(),
  }
})
vi.mock("../db/apply-results.js", () => ({ getPool: mocks.getPool }))
vi.mock("../db/application-task-state.js", () => ({ isUserActive: mocks.isUserActive }))
vi.mock("../db/reviewed-application-submit-pre-arm.js", () => ({ inspectQueuedReviewedSubmissionReadiness: mocks.inspect }))
vi.mock("./unattended-apply-control.js", () => ({ evaluateUnattendedApplyControl: mocks.evaluate }))
vi.mock("../rate-limit.js", () => ({ checkRateLimit: mocks.rateLimit }))
vi.mock("./application-completed-fill-claim.js", async importOriginal => ({
  ...await importOriginal<typeof import("./application-completed-fill-claim.js")>(),
  claimCompletedFillSubmission: mocks.claim,
  consumeConfirmedCompletedFillClaimFailure: mocks.claimFailure,
}))

const ownerToken = "bull-worker-lock-token"
const identity = {
  userId: "owner", sessionId: "session", jobId: "job", applicationTaskId: "task",
  fillTurnId: "fill", receiptId: "approval", constraintHash: "a".repeat(64),
}
const target: SubmitOutboxIntent = {
  ...identity, workerTaskId: `apply-submit-${createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.receiptId])).digest("hex")}`,
  submitPayload: {
    ...identity, operation: "submit",
    applyUrl: "https://boards.greenhouse.io/example-reviewed-native/jobs/1",
    personaId: "server-side", resumePath: "",
  },
}
const unavailable = { name: "UnrecoverableError", message: "completed_fill_admission_unavailable" }

function bind() {
  const onReady = vi.fn<Parameters<typeof createCompletedFillAdmission>[0]["onReady"]>().mockResolvedValue(undefined)
  const isQueuePaused = vi.fn<() => Promise<boolean>>().mockResolvedValue(false)
  const admission = createCompletedFillAdmission({ target, onReady })
  const processor = createCompletedFillJobProcessor(admission, isQueuePaused)
  const moveToDelayed = vi.fn<Job<ApplyTaskPayload>["moveToDelayed"]>().mockResolvedValue(undefined)
  const job = {
    id: target.workerTaskId, data: { ...target.submitPayload }, token: ownerToken, attemptsMade: 0, attemptsStarted: 1,
    opts: { attempts: 3, backoff: { type: "exponential", delay: 60_000 } }, moveToDelayed, extendLock: vi.fn(async () => 1),
  } satisfies Pick<Job<ApplyTaskPayload>, "id" | "data" | "token" | "attemptsMade" | "attemptsStarted" | "opts" | "moveToDelayed" | "extendLock">
  const run = (token?: string, override: Partial<Job<ApplyTaskPayload>> = {}) =>
    processor({ ...job, ...override } as unknown as Job<ApplyTaskPayload>, token)
  return { onReady, isQueuePaused, admission, job, moveToDelayed, run }
}

function queryResult(sql: string) {
  return { rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [], command: sql }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.client.query.mockImplementation(async (sql: string) => queryResult(sql))
  mocks.isUserActive.mockResolvedValue(true)
  mocks.evaluate.mockResolvedValue({ allowed: true, flow: "greenhouse" })
  mocks.rateLimit.mockResolvedValue({ allowed: true })
  mocks.inspect.mockResolvedValue({ kind: "ready" })
  mocks.claim.mockResolvedValue({})
  mocks.claimFailure.mockReturnValue(null)
})

describe("private completed Fill admission", () => {
  it("renews only the live original Job and exact execution scope", async () => {
    const f = bind(); let originalScope: Parameters<typeof renewCompletedFillJobLease>[1] | undefined
    f.onReady.mockImplementationOnce(async (scope, _binding, handoff) => {
      const received = consumeCompletedFillClaimHandoff(handoff)!
      originalScope = scope
      expect(await renewCompletedFillJobLease(received.job, { ...scope, executionId: "foreign" })).toBe(false)
      expect(await renewCompletedFillJobLease({ ...received.job } as Job<ApplyTaskPayload>, scope)).toBe(false)
      expect(await renewCompletedFillJobLease(received.job, scope)).toBe(true)
      f.job.extendLock.mockResolvedValueOnce(0)
      expect(await renewCompletedFillJobLease(received.job, scope)).toBe(false)
    })
    await createCompletedFillJobProcessor(f.admission, f.isQueuePaused)(f.job as never, ownerToken)
    expect(await renewCompletedFillJobLease(f.job as never, originalScope!)).toBe(false)
  })
  it.each([0, -1])("never hands off a committed claim when Redis renewal returns %s", async result => {
    const f = bind(); f.job.extendLock.mockResolvedValue(result)
    await expect(f.run(ownerToken)).rejects.toMatchObject(unavailable)
    expect(f.onReady).not.toHaveBeenCalled()
  })
  it("fails closed if Redis renewal is unavailable", async () => {
    const f = bind(); f.job.extendLock.mockRejectedValue(new Error("private redis error"))
    await expect(f.run(ownerToken)).rejects.toMatchObject(unavailable)
    expect(f.onReady).not.toHaveBeenCalled()
  })
  it("does not hand off when cancellation races a successful Redis renewal", async () => {
    const f = bind(); const abort = new AbortController(); let finish!: (value: number) => void
    f.job.extendLock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = createCompletedFillJobProcessor(f.admission, f.isQueuePaused)(f.job as never, ownerToken, abort.signal)
    await vi.waitFor(() => expect(f.job.extendLock).toHaveBeenCalledOnce())
    abort.abort(); finish(1)
    await expect(pending).rejects.toMatchObject(unavailable)
    expect(f.onReady).not.toHaveBeenCalled()
  })
  it("hands off the original Job and queue callback once, only while onReady is live", async () => {
    const f = bind(); let captured: Parameters<typeof consumeCompletedFillClaimHandoff>[0] | undefined
    let current: (() => boolean) | undefined
    f.onReady.mockImplementationOnce(async (scope, binding, handoff) => {
      captured = handoff
      const received = consumeCompletedFillClaimHandoff(handoff)
      expect(received?.job).toBe(f.job); expect(received?.isQueuePaused).toBe(f.isQueuePaused)
      expect(received?.scope).toBe(scope); expect(received?.binding).toBe(binding)
      expect(received?.target).toEqual(target); expect(Object.isFrozen(received?.target.submitPayload)).toBe(true)
      expect(received?.current()).toBe(true); current = received?.current
      expect(consumeCompletedFillClaimHandoff(handoff)).toBeNull()
    })
    await createCompletedFillJobProcessor(f.admission, f.isQueuePaused)(f.job as never, ownerToken)
    expect(current?.()).toBe(false); expect(consumeCompletedFillClaimHandoff(captured!)).toBeNull()
    expect(consumeCompletedFillClaimHandoff({} as never)).toBeNull()
  })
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
    expect(onReady.mock.calls[0]?.[1]).toBe(await mocks.claim.mock.results[0]?.value)
    expect(mocks.pool.connect).toHaveBeenCalledOnce()
    expect(mocks.client.query).toHaveBeenNthCalledWith(1, "BEGIN")
    expect(mocks.client.query).toHaveBeenNthCalledWith(2, "SELECT set_config($1, $2, true)", ["app.user_id", identity.userId])
    expect(mocks.inspect).toHaveBeenCalledExactlyOnceWith(mocks.pool, mocks.client, scope)
    expect(mocks.client.query).toHaveBeenNthCalledWith(3, expect.stringContaining('FOR UPDATE OF outbox'), [
      identity.jobId, identity.userId, target.submitPayload.applyUrl, identity.sessionId, target.workerTaskId, JSON.stringify(target),
      expect.stringMatching(/^application-submit-outbox-[a-f0-9]{64}$/), expect.stringMatching(/^application-submit:[a-f0-9]{64}$/), "application.submit.dispatch",
    ])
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
    const incomplete = createCompletedFillAdmission({ target, onReady: undefined as never })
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
    const admission = createCompletedFillAdmission({ target: original, onReady })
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
      if (fault === "proof unavailable" || fault === "proof exception" || fault === "different persisted delivery") {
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

  it("grants at most one handoff when matching deliveries race", async () => {
    const { run, onReady } = bind()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let arrivals = 0
    mocks.rateLimit.mockImplementation(async () => {
      if (++arrivals === 2) release()
      await gate
      return { allowed: true }
    })
    const outcomes = await Promise.allSettled([run(ownerToken), run(ownerToken)])
    expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1)
    expect(outcomes.filter(result => result.status === "rejected")).toHaveLength(1)
    expect(onReady).toHaveBeenCalledOnce()
  })

  it("honors revocation after processor creation and during asynchronous readiness", async () => {
    const first = bind()
    revokeCompletedFillAdmission(first.admission)
    await expect(first.run(ownerToken)).rejects.toMatchObject(unavailable)
    expect(first.onReady).not.toHaveBeenCalled()

    const second = bind()
    mocks.inspect.mockImplementationOnce(async () => {
      revokeCompletedFillAdmission(second.admission)
      return { kind: "ready" }
    })
    await expect(second.run(ownerToken)).rejects.toMatchObject(unavailable)
    expect(second.onReady).not.toHaveBeenCalled()
    expect(second.moveToDelayed).not.toHaveBeenCalled()
  })

  it("rejects an unconfirmed commit and discards the connection", async () => {
    mocks.client.query.mockImplementation(async (sql: string) => sql === "COMMIT"
      ? { rows: [], command: "ROLLBACK" } : queryResult(sql))
    const { run, onReady } = bind()
    await expect(run(ownerToken)).rejects.toMatchObject(unavailable)
    expect(onReady).not.toHaveBeenCalled()
    expect(mocks.client.release).toHaveBeenCalledWith(true)
  })

  it.each(["throw", "wrong command"])("discards the readiness connection when BEGIN is unconfirmed: %s", async fault => {
    mocks.client.query.mockImplementation(async (sql: string) => {
      if (sql === "BEGIN" && fault === "throw") throw new Error("connection lost")
      if (sql === "BEGIN") return { rows: [], command: "ROLLBACK" }
      return queryResult(sql)
    })
    const { run, onReady } = bind()
    await expect(run(ownerToken)).rejects.toMatchObject(unavailable)
    expect(mocks.inspect).not.toHaveBeenCalled()
    expect(onReady).not.toHaveBeenCalled()
    expect(mocks.client.release).toHaveBeenCalledWith(true)
  })

  it("refuses cancellation and delivery drift during the readiness transaction", async () => {
    const { admission, isQueuePaused, job, onReady } = bind()
    const abort = new AbortController()
    mocks.inspect.mockImplementationOnce(async () => { abort.abort(); return { kind: "ready" } })
    await expect(createCompletedFillJobProcessor(admission, isQueuePaused)(job as never, ownerToken, abort.signal))
      .rejects.toMatchObject(unavailable)
    expect(onReady).not.toHaveBeenCalled()
    const next = bind()
    mocks.inspect.mockImplementationOnce(async () => { next.job.id = "another-job"; return { kind: "ready" } })
    await expect(createCompletedFillJobProcessor(next.admission, next.isQueuePaused)(next.job as never, ownerToken))
      .rejects.toMatchObject(unavailable)
    expect(next.onReady).not.toHaveBeenCalled()
  })

  it.each(["revoke", "abort", "drift"] as const)("does not hand off if %s happens when the claim returns", async fault => {
    const { admission, isQueuePaused, job, onReady } = bind()
    const abort = new AbortController()
    mocks.claim.mockImplementationOnce(async () => {
      if (fault === "revoke") revokeCompletedFillAdmission(admission)
      if (fault === "abort") abort.abort()
      if (fault === "drift") job.id = "another-job"
      return {}
    })
    const error = await createCompletedFillJobProcessor(admission, isQueuePaused)(job as never, ownerToken, abort.signal).catch(value => value)
    expect(error).toMatchObject(unavailable)
    const authority = consumeCompletedFillClaimFailure(error)
    expect(authority?.scope.workerTaskId).toBe(target.workerTaskId); expect(authority?.binding).toBe(await mocks.claim.mock.results[0]?.value)
    expect(consumeCompletedFillClaimFailure(error)).toBeNull()
    expect(JSON.stringify(error)).not.toContain(identity.sessionId)
    expect(onReady).not.toHaveBeenCalled()
  })
  it("does not manufacture claimed authority for an unconfirmed claim or a forged error", async () => {
    const f = bind(); mocks.claim.mockRejectedValueOnce(new Error("commit unknown"))
    const error = await f.run(ownerToken).catch(value => value)
    expect(error).toMatchObject(unavailable)
    expect(consumeCompletedFillClaimFailure(error)).toBeNull()
    expect(consumeCompletedFillClaimFailure(new UnrecoverableError("completed_fill_admission_unavailable"))).toBeNull()
  })
  it("preserves exact private authority when C2 confirms commit but loses currentness", async () => {
    const f = bind()
    mocks.claim.mockImplementationOnce(async (_pool, scope) => {
      const binding = createCompletedFillSubmitReservationBinding(scope)
      mocks.claimFailure.mockReturnValueOnce({ scope, binding })
      throw new Error("completed_fill_claim_unavailable")
    })
    const error = await f.run(ownerToken).catch(value => value)
    expect(error).toMatchObject(unavailable)
    const authority = consumeCompletedFillClaimFailure(error)
    expect(authority?.scope.workerTaskId).toBe(target.workerTaskId); expect(authority?.binding).toBeDefined()
    expect(consumeCompletedFillClaimFailure(error)).toBeNull(); expect(f.onReady).not.toHaveBeenCalled()
  })
  it("rejects a confirmed failure bound to a different execution", async () => {
    const f = bind()
    mocks.claim.mockImplementationOnce(async (_pool, scope) => {
      const binding = createCompletedFillSubmitReservationBinding(scope)
      mocks.claimFailure.mockReturnValueOnce({ scope: { ...scope, executionId: "foreign" }, binding })
      throw new Error("completed_fill_claim_unavailable")
    })
    const error = await f.run(ownerToken).catch(value => value)
    expect(consumeCompletedFillClaimFailure(error)).toBeNull(); expect(f.onReady).not.toHaveBeenCalled()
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
