import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const bullMqMocks = vi.hoisted(() => ({ queueConstructor: vi.fn(), workerConstructor: vi.fn(), processor: undefined as undefined | ((job: { data: unknown; attemptsMade: number }) => Promise<unknown>) }))
const leaseReleaseObservation = vi.hoisted(() => ({ calls: [] as unknown[][], override: undefined as ((args: unknown[]) => Promise<boolean>) | undefined,
  terminalCalls: [] as unknown[][], terminalOverride: undefined as ((args: unknown[]) => Promise<"committed" | "replayed" | "unavailable">) | undefined }))
vi.mock("bullmq", async importOriginal => {
  const actual = await importOriginal<typeof import("bullmq")>()
  return { ...actual, Queue: bullMqMocks.queueConstructor, Worker: bullMqMocks.workerConstructor }
})
vi.mock("./lease.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./lease.js")>()
  return { ...actual,
    releaseTurnLease: (...args: Parameters<typeof actual.releaseTurnLease>) => {
      leaseReleaseObservation.calls.push(args)
      return leaseReleaseObservation.override ? leaseReleaseObservation.override(args) : actual.releaseTurnLease(...args)
    },
    releaseTurnLeaseWithTerminalDlq: (...args: Parameters<typeof actual.releaseTurnLeaseWithTerminalDlq>) => {
      leaseReleaseObservation.terminalCalls.push(args)
      return leaseReleaseObservation.terminalOverride ? leaseReleaseObservation.terminalOverride(args) : actual.releaseTurnLeaseWithTerminalDlq(...args)
    },
  }
})
vi.mock("ioredis", () => ({ Redis: vi.fn().mockImplementation(() => ({ disconnect: vi.fn() })) }))
const approvedFill = vi.hoisted(() => ({ claim: vi.fn(), proof: vi.fn() }))
vi.mock("./approved-fill-terminal-claim.js", () => ({
  claimApprovedFillTerminalLease: approvedFill.claim, getApprovedFillTerminalClaim: approvedFill.proof,
}))

import { createTurnQueue, markTurnDispatchClaimed, runTurnJob, TurnExecutionRegistry, type RunTurnJobOptions, type TurnExecutionResult } from "./turn-queue.js"
import { protectedApprovedFillTerminalAdmission } from "./turn-queue-admission.js"
import { turnJobId } from "./recovery-scanner-common.js"
import type { TurnLease } from "./lease.js"
import { RootAbortControllerRegistry } from "../interrupt/registry.js"
import { COGNITIVE_AGENDA_RESUME_FENCE_INVALID } from "./dlq.js"
import { SessionPauseRequestedError } from "../session-gate.js"
import { TurnQuestionSteeringRefreshCommittedError } from "./turn-question-contract.js"
import { TurnStateRefreshRetryError } from "./turn-execution-question.js"
import { ProviderResultUnknownTerminalError } from "./turn-provider-result-unknown-terminal.js"

const lease: TurnLease = {
  turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1", userId: "user_1", leaseVersion: 1,
  leaseStartedAt: new Date("2026-09-01T00:00:00.000Z"), leaseExpiresAt: new Date("2026-09-01T00:01:00.000Z"),
}

function compactSql(sql: string): string { return sql.replace(/\s+/g, " ").replace(/\s*=\s*/g, "=").trim() }
function containsSql(sql: string, fragment: string): boolean { return compactSql(sql).includes(compactSql(fragment)) }

function approvedQueueFixture(execute: RunTurnJobOptions["execute"]) {
  const queries: Array<[string, unknown[] | undefined]> = []
  const turn = { status: "in_progress" }
  const client = { query: vi.fn(async (sql: string, values?: unknown[]) => {
    queries.push([sql, values])
    if (sql.includes('SELECT session."userId"')) return { rows: [{ userId: lease.userId }], rowCount: 1 }
    if (sql.includes(`session."status" = 'running'`)) return { rows: [], rowCount: 0 }
    if (sql.includes('SELECT "status" FROM "agent_turns"')) return { rows: [{ status: turn.status }], rowCount: 1 }
    if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: lease.sessionId }], rowCount: 1 }
    return { rows: [], rowCount: 1 }
  }), release: vi.fn() }
  const active = new TurnExecutionRegistry()
  const options: RunTurnJobOptions = { pool: { connect: vi.fn().mockResolvedValue(client) }, execute, active, now: () => new Date(),
    approvedFillTerminalAdmission: protectedApprovedFillTerminalAdmission }
  const job = { data: { turnId: lease.turnId, sessionId: lease.sessionId, ownerId: lease.ownerId },
    attemptsMade: 4, id: turnJobId(lease.turnId, 17) }
  return { queries, active, turn, options, job }
}

function heldCompletion() {
  let release!: () => void
  let started!: (signal: AbortSignal) => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const entered = new Promise<AbortSignal>(resolve => { started = resolve })
  const execute = vi.fn<RunTurnJobOptions["execute"]>(async ({ signal }) => {
    started(signal)
    await hold
    signal.throwIfAborted()
    return { status: "completed" }
  })
  return { execute, entered, release }
}

describe("guarded approved Fill queue completion", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(lease.leaseStartedAt)
    approvedFill.claim.mockReset().mockResolvedValue(lease)
    approvedFill.proof.mockReset().mockImplementation(value => value === lease ? { rootTaskId: "original-root" } : undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    approvedFill.claim.mockReset()
    approvedFill.proof.mockReset()
  })

  it("keeps the normal worker disabled and passes only the original approved lease to the opted-in executor", async () => {
    const execute = vi.fn<RunTurnJobOptions["execute"]>(async () => ({ status: "completed" }))
    const f = approvedQueueFixture(execute)
    await expect(runTurnJob(f.job, { ...f.options, approvedFillTerminalAdmission: undefined }))
      .resolves.toEqual({ status: "skipped", reasonCode: "lease_not_available" })
    expect(approvedFill.claim).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()

    await expect(runTurnJob(f.job, f.options)).resolves.toEqual({ status: "completed" })
    expect(approvedFill.claim).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ payload: f.job.data, dispatchGeneration: 17 }))
    expect(execute.mock.calls[0]?.[0].lease).toBe(lease)
    expect(f.queries.filter(([sql]) => ['UPDATE "agent_turns"', 'UPDATE "sub_agent_tasks"', 'UPDATE "agent_outbox"']
      .some(table => sql.includes(table)))).toEqual([])
    expect(f.active.size).toBe(0)
  })

  it("keeps the original deadline and joins the writer before recovering an expired claim", async () => {
    const work = heldCompletion()
    const f = approvedQueueFixture(work.execute)
    const pending = runTurnJob(f.job, f.options)
    try {
      const signal = await work.entered
      await vi.advanceTimersByTimeAsync(20_001)
      expect(signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(39_999)
      expect(signal.aborted).toBe(true)
      expect(f.active.size).toBe(1)
      expect(f.queries.some(([sql]) => sql.includes('UPDATE "agent_turns"') || sql.includes('UPDATE "sub_agent_tasks"'))).toBe(false)
      work.release()
      await expect(pending).resolves.toEqual({ status: "requeued", reasonCode: "lease_lost" })
      const leaseWrites = f.queries.filter(([sql]) => sql.includes('UPDATE "agent_turns"'))
      expect(leaseWrites).toHaveLength(1)
      expect(leaseWrites[0]?.[0]).toContain(`"status" = 'in_progress'`)
      expect(leaseWrites[0]?.[1]).toEqual([lease.turnId, lease.sessionId, lease.ownerId, lease.leaseVersion, lease.leaseExpiresAt])
      expect(f.active.size).toBe(0)
    } finally { work.release(); await pending.catch(() => undefined) }
  })

  it("joins the private writer and settlement through the active shutdown hook", async () => {
    const work = heldCompletion()
    const f = approvedQueueFixture(work.execute)
    const pending = runTurnJob(f.job, f.options)
    try {
      const signal = await work.entered
      let joined = false
      const shutdown = f.active.values()[0]!.abort().then(() => { joined = true })
      await vi.advanceTimersByTimeAsync(1)
      expect(signal.aborted).toBe(true)
      expect(joined).toBe(false)
      expect(f.queries.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
      work.release()
      await shutdown
      expect(joined).toBe(true)
      await expect(pending).resolves.toEqual({ status: "requeued", reasonCode: "lease_lost" })
      expect(f.active.size).toBe(0)
    } finally { work.release(); await pending.catch(() => undefined) }
  })

  it("observes durable Stop without issuing another terminal or release write", async () => {
    const interrupts = new RootAbortControllerRegistry()
    const f = approvedQueueFixture(async ({ signal }) => {
      f.turn.status = "interrupted"
      interrupts.stop({ userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId })
      signal.throwIfAborted()
      throw new Error("expected Stop signal")
    })
    await expect(runTurnJob(f.job, { ...f.options, interrupts })).resolves.toMatchObject({ status: "interrupted" })
    expect(f.queries.some(([sql]) => sql.includes('UPDATE "agent_turns"') || sql.includes('UPDATE "sub_agent_tasks"'))).toBe(false)
  })

  it("expires just the owned Turn for recovery when the private writer encounters Pause", async () => {
    const f = approvedQueueFixture(async () => { throw new SessionPauseRequestedError() })
    await expect(runTurnJob(f.job, f.options)).resolves.toEqual({ status: "requeued", reasonCode: "approved_fill_completion_fenced" })
    expect(f.queries.filter(([sql]) => sql.includes('UPDATE "agent_turns"'))).toEqual([
      [expect.stringContaining('SET "leaseOwnerId" = NULL'), [lease.turnId, lease.sessionId, lease.ownerId, lease.leaseVersion, lease.leaseStartedAt]],
    ])
    expect(f.queries.some(([sql]) => sql.includes('UPDATE "sub_agent_tasks"') || sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("releases only the exact current lease before allowing the ordinary bounded retry of a storage failure", async () => {
    const error = new Error("fixture terminal write failed")
    const f = approvedQueueFixture(async () => { throw error })
    await expect(runTurnJob({ ...f.job, attemptsMade: 0 }, f.options)).rejects.toBe(error)
    const writes = f.queries.filter(([sql]) => sql.includes('UPDATE "agent_turns"'))
    expect(writes).toEqual([
      [expect.stringContaining('SET "status"=$5'), [lease.turnId, lease.sessionId, lease.ownerId, lease.leaseVersion, "queued", lease.leaseStartedAt, lease.userId]],
    ])
    expect(f.queries.some(([sql]) => sql.includes('UPDATE "sub_agent_tasks"') || sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
  })
})

describe("Turn queue worker polling", () => {
  it("uses the canonical Turn fallback while preserving a valid explicit override", async () => {
    const priorStalledInterval = process.env.BULLMQ_STALLED_INTERVAL_MS
    const priorDrainDelay = process.env.BULLMQ_DRAIN_DELAY_SECONDS
    bullMqMocks.queueConstructor.mockImplementation(() => ({
      add: vi.fn(), getJob: vi.fn().mockResolvedValue(undefined), close: vi.fn(),
    }))
    bullMqMocks.workerConstructor.mockImplementation(() => ({ close: vi.fn() }))
    try {
      delete process.env.BULLMQ_STALLED_INTERVAL_MS
      delete process.env.BULLMQ_DRAIN_DELAY_SECONDS
      const defaultTurn = createTurnQueue({ pool: {} as never, execute: vi.fn() })
      expect(bullMqMocks.workerConstructor.mock.calls.at(-1)?.[2]).toMatchObject({ drainDelay: 10, stalledInterval: 30_000 })
      await defaultTurn.close()

      process.env.BULLMQ_STALLED_INTERVAL_MS = "180000"
      const overriddenTurn = createTurnQueue({ pool: {} as never, execute: vi.fn() })
      expect(bullMqMocks.workerConstructor.mock.calls.at(-1)?.[2]).toMatchObject({ drainDelay: 10, stalledInterval: 180_000 })
      await overriddenTurn.close()
    } finally {
      if (priorStalledInterval === undefined) delete process.env.BULLMQ_STALLED_INTERVAL_MS
      else process.env.BULLMQ_STALLED_INTERVAL_MS = priorStalledInterval
      if (priorDrainDelay === undefined) delete process.env.BULLMQ_DRAIN_DELAY_SECONDS
      else process.env.BULLMQ_DRAIN_DELAY_SECONDS = priorDrainDelay
      bullMqMocks.queueConstructor.mockReset()
      bullMqMocks.workerConstructor.mockReset()
    }
  })
})

function pool(mode: { source?: string; executionMode?: string | null } = {}) {
  const calls: string[] = []
  const queries: Array<[string, unknown[] | undefined]> = []
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push(sql); queries.push([sql, params])
      if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8: "42" }], rowCount: 1 }
      return { rows: [{ ...lease, id: lease.turnId, leaseOwnerId: lease.ownerId, source: mode.source ?? "user", executionMode: mode.executionMode ?? null }], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) }, calls, queries }
}

function interruptedAfterHeartbeatPool() {
  const calls: Array<[string, unknown[] | undefined]> = []
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8: "42" }], rowCount: 1 }
      if (containsSql(sql, 'SET "leaseExpiresAt"')) return { rows: [], rowCount: 0 }
      if (containsSql(sql, 'SET "leaseOwnerId"=NULL,"leaseExpiresAt"=$5')) return { rows: [], rowCount: 0 }
      if (containsSql(sql, 'SET "status"=$5')) return { rows: [], rowCount: 0 }
      if (sql.includes('SELECT "status" FROM "agent_turns"')) return { rows: [{ status: "interrupted" }], rowCount: 1 }
      return { rows: [{ ...lease, id: lease.turnId, leaseOwnerId: lease.ownerId }], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) }, calls }
}

function waitingPool() {
  const state = { turnStatus: "queued", leaseOwnerId: null as string | null, leaseVersion: 0 }
  const calls: string[] = []
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push(sql)
      if (containsSql(sql, `SET "status" = 'in_progress'`)) {
        state.turnStatus = "in_progress"
        state.leaseOwnerId = String(params?.[2])
        state.leaseVersion = 1
        return { rows: [{ ...lease, id: lease.turnId, leaseOwnerId: state.leaseOwnerId, leaseVersion: state.leaseVersion }], rowCount: 1 }
      }
      if (sql.includes('UPDATE "agent_outbox"')) return { rows: [], rowCount: 1 }
      if (containsSql(sql, 'SET "status" = $5')) {
        const next = String(params?.[4])
        const allowed = state.turnStatus === "in_progress"
          || (state.turnStatus === "waiting_for_user" && next === "waiting_for_user")
          || (state.turnStatus === "waiting_for_approval" && next === "waiting_for_approval")
        if (!allowed || state.leaseOwnerId !== params?.[2] || state.leaseVersion !== params?.[3]) return { rows: [], rowCount: 0 }
        state.turnStatus = next
        state.leaseOwnerId = null
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) }, calls, state, persistWait: (status: "waiting_for_user" | "waiting_for_approval" = "waiting_for_user") => { state.turnStatus = status } }
}

describe("Turn queue processor", () => {
  it("forwards the private capability only to terminal lease releases", async () => {
    const capability = Object.freeze({ persistTerminalLocator: true, maintainEligibleDirectory: true } as const)
    leaseReleaseObservation.calls.length = 0
    leaseReleaseObservation.override = async () => true
    try {
      await expect(runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
        { pool: pool().pool as never, execute: vi.fn().mockResolvedValue({ status: "failed" }), terminalLocatorOptions: capability },
      )).resolves.toMatchObject({ status: "failed" })
      expect(leaseReleaseObservation.calls.at(-1)?.[2]).toBe("failed")
      expect(leaseReleaseObservation.calls.at(-1)?.[4]).toBe(capability)
      expect(leaseReleaseObservation.terminalCalls).toHaveLength(0)

      leaseReleaseObservation.calls.length = 0
      await expect(runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
        { pool: pool().pool as never, execute: vi.fn().mockResolvedValue({ status: "interrupted" }), terminalLocatorOptions: capability },
      )).resolves.toMatchObject({ status: "interrupted" })
      expect(leaseReleaseObservation.calls.at(-1)?.[2]).toBe("interrupted")
      expect(leaseReleaseObservation.calls.at(-1)?.[4]).toBe(capability)

      leaseReleaseObservation.calls.length = 0
      const waitHandoff = vi.fn(async () => undefined)
      await expect(runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
        { pool: pool().pool as never, execute: vi.fn().mockResolvedValue({ status: "waiting_for_dependency", waitId: "wait-1" }), waitHandoff, terminalLocatorOptions: capability },
      )).resolves.toMatchObject({ status: "waiting_for_dependency" })
      expect(waitHandoff).toHaveBeenCalledOnce()
      expect(leaseReleaseObservation.calls).toHaveLength(0)

      await expect(runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
        { pool: pool().pool as never, execute: vi.fn(async () => { throw new Error("retry-test") }), terminalLocatorOptions: capability },
      )).rejects.toThrow("retry-test")
      expect(leaseReleaseObservation.calls.at(-1)?.[2]).toBe("queued")
      expect(leaseReleaseObservation.calls.at(-1)?.[4]).toBeUndefined()
    } finally {
      leaseReleaseObservation.override = undefined
      leaseReleaseObservation.calls.length = 0
      leaseReleaseObservation.terminalOverride = undefined
      leaseReleaseObservation.terminalCalls.length = 0
    }
  })

  it("forwards the trusted locator opt-in through the registered Bull processor and leaves default off", async () => {
    const capability = Object.freeze({ persistTerminalLocator: true, maintainEligibleDirectory: true } as const)
    const fake = pool()
    const processors: Array<NonNullable<typeof bullMqMocks.processor>> = []
    bullMqMocks.queueConstructor.mockImplementation(() => ({ add: vi.fn(), getJob: vi.fn().mockResolvedValue(undefined), close: vi.fn() }))
    bullMqMocks.workerConstructor.mockImplementation((_name, handler) => { processors.push(handler); return { close: vi.fn() } })
    leaseReleaseObservation.override = async () => true
    try {
      const opted = createTurnQueue({ pool: fake.pool as never, execute: vi.fn().mockResolvedValue({ status: "failed" }), terminalLocatorOptions: capability })
      await expect(processors[0]?.({ data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 }))
        .resolves.toMatchObject({ status: "failed" })
      expect(leaseReleaseObservation.calls.at(-1)?.[4]).toBe(capability)
      await opted.close()

      leaseReleaseObservation.calls.length = 0
      const legacy = createTurnQueue({ pool: fake.pool as never, execute: vi.fn().mockResolvedValue({ status: "failed" }) })
      await expect(processors[1]?.({ data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 }))
        .resolves.toMatchObject({ status: "failed" })
      expect(leaseReleaseObservation.calls.at(-1)?.[4]).toBeUndefined()
      await legacy.close()
    } finally {
      leaseReleaseObservation.override = undefined
      leaseReleaseObservation.calls.length = 0
      bullMqMocks.queueConstructor.mockReset()
      bullMqMocks.workerConstructor.mockReset()
    }
  })

  it("does not reclassify a rejected opted-in terminal release as a fresh executor failure", async () => {
    const capability = Object.freeze({ persistTerminalLocator: true, maintainEligibleDirectory: true } as const)
    const fake = pool()
    const refusal = new Error("terminal maintenance refused")
    leaseReleaseObservation.calls.length = 0
    leaseReleaseObservation.override = async () => { throw refusal }
    try {
      await expect(runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 4 },
        { pool: fake.pool as never, execute: vi.fn().mockResolvedValue({ status: "failed" }), terminalLocatorOptions: capability },
      )).rejects.toBe(refusal)
      expect(leaseReleaseObservation.calls).toHaveLength(1)
      expect(leaseReleaseObservation.terminalCalls).toHaveLength(0)
      expect(fake.queries.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"') && sql.includes("agent.turn.dlq"))).toBe(false)
    } finally {
      leaseReleaseObservation.override = undefined
      leaseReleaseObservation.calls.length = 0
    }
  })

  it("uses only the confirmed terminal transaction for an opted-in final DLQ", async () => {
    const capability = Object.freeze({ persistTerminalLocator: true, maintainEligibleDirectory: true } as const)
    const fake = pool()
    leaseReleaseObservation.terminalCalls.length = 0
    leaseReleaseObservation.terminalOverride = async () => "committed"
    try {
      await expect(runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 4 },
        { pool: fake.pool as never, execute: vi.fn(async () => { throw new Error("private provider detail") }), terminalLocatorOptions: capability },
      )).resolves.toEqual({ status: "dead_lettered", reasonCode: "max_retries_exhausted" })
      const call = leaseReleaseObservation.terminalCalls[0]
      expect(leaseReleaseObservation.terminalCalls).toHaveLength(1)
      expect(call?.[0]).toBe(fake.pool)
      expect(call?.[1]).toEqual(lease)
      expect(call?.[3]).toBe(capability)
      expect(call?.[4]).toMatchObject({ turnId: lease.turnId, sessionId: lease.sessionId, ownerId: lease.ownerId,
        attemptsMade: 5, reason_code: "max_retries_exhausted", error_code: "turn_execution_error" })
      expect(JSON.stringify(call?.[4])).not.toContain("private provider detail")
      expect(leaseReleaseObservation.calls).toHaveLength(0)
      expect(fake.queries.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"') && sql.includes("agent.turn.dlq"))).toBe(false)
    } finally {
      leaseReleaseObservation.terminalOverride = undefined
      leaseReleaseObservation.terminalCalls.length = 0
    }
  })

  it("acks an exact terminal replay without claiming a new DLQ and rejects an unconfirmed settlement", async () => {
    const capability = Object.freeze({ persistTerminalLocator: true, maintainEligibleDirectory: true } as const)
    const fake = pool()
    leaseReleaseObservation.terminalOverride = async () => "replayed"
    try {
      await expect(runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 4 },
        { pool: fake.pool as never, execute: vi.fn(async () => { throw new Error("already terminal") }), terminalLocatorOptions: capability },
      )).resolves.toEqual({ status: "skipped", reasonCode: "terminal_already_committed" })
      expect(leaseReleaseObservation.terminalCalls).toHaveLength(1)
      expect(leaseReleaseObservation.calls).toHaveLength(0)
      expect(fake.queries.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"') && sql.includes("agent.turn.dlq"))).toBe(false)

      leaseReleaseObservation.terminalCalls.length = 0
      leaseReleaseObservation.terminalOverride = async () => "unavailable"
      await expect(runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 4 },
        { pool: fake.pool as never, execute: vi.fn(async () => { throw new Error("ambiguous executor failure") }), terminalLocatorOptions: capability },
      )).rejects.toMatchObject({ code: "lease_lost" })
      expect(leaseReleaseObservation.terminalCalls).toHaveLength(1)
      expect(leaseReleaseObservation.calls).toHaveLength(0)
    } finally {
      leaseReleaseObservation.terminalOverride = undefined
      leaseReleaseObservation.terminalCalls.length = 0
    }
  })

  it("does not accept an in-memory Stop as an opted-in durable interrupt receipt", async () => {
    const capability = Object.freeze({ persistTerminalLocator: true, maintainEligibleDirectory: true } as const)
    const fake = pool()
    const interrupts = new RootAbortControllerRegistry()
    const execute = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      if (signal.aborted) return onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
      interrupts.stop({ userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId }, "user_stop")
    }))
    leaseReleaseObservation.calls.length = 0
    try {
      await expect(runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
        { pool: fake.pool as never, execute, interrupts, isInterrupted: vi.fn().mockResolvedValue(false), terminalLocatorOptions: capability },
      )).rejects.toMatchObject({ code: "lease_lost" })
      expect(leaseReleaseObservation.calls).toHaveLength(0)
    } finally {
      leaseReleaseObservation.calls.length = 0
    }
  })

  it("scopes dispatch claim bookkeeping by session and turn key", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 })
    const fakePool = { connect: vi.fn().mockResolvedValue({ query, release: vi.fn() }) }

    await markTurnDispatchClaimed(fakePool as never, { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" })

    const [sql, params] = query.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('"topic" = \'agent.turn.dispatch\'')
    expect(sql).toContain('"idempotencyKey" = $1')
    expect(sql).toContain('"aggregateId" = $2')
    expect(params).toEqual(["turn-dispatch:turn_1", "session_1"])
  })

  it("does not execute a duplicate when the conditional lease claim loses", async () => {
    const fake = pool()
    const execute = vi.fn()
    const claimClient = fake.pool.connect as ReturnType<typeof vi.fn>
    claimClient.mockResolvedValueOnce({
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }), release: vi.fn(),
    })
    await expect(runTurnJob({ data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_2" }, attemptsMade: 0 }, { pool: fake.pool, execute })).resolves.toEqual({ status: "skipped", reasonCode: "lease_not_available" })
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([null, "legacy_pipeline_adapter", "malformed"] as const)(
    "rejects canonical queue intake for an automation Turn pinned %s before lease work",
    async executionMode => {
      const fake = pool({ source: "automation", executionMode })
      const execute = vi.fn()

      await expect(runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
        { pool: fake.pool as never, execute, requireCanonicalAutomationMode: true },
      )).rejects.toMatchObject({ code: "automation_mode_not_canonical" })

      expect(fake.calls).toHaveLength(1)
      expect(fake.calls[0]).toContain('SELECT turn."source", turn."executionMode"')
      expect(execute).not.toHaveBeenCalled()
    },
  )

  it("allows canonical-pinned automation at queue intake and keeps direct legacy adapter leases compatible", async () => {
    const canonical = pool({ source: "automation", executionMode: "canonical_task_graph" })
    const executeCanonical = vi.fn().mockResolvedValue({ status: "completed" as const })
    await expect(runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: canonical.pool as never, execute: executeCanonical, requireCanonicalAutomationMode: true },
    )).resolves.toEqual({ status: "completed" })
    expect(executeCanonical).toHaveBeenCalledOnce()

    const legacyAdapter = pool({ source: "automation", executionMode: "legacy_pipeline_adapter" })
    const executeLegacy = vi.fn().mockResolvedValue({ status: "completed" as const })
    await expect(runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: legacyAdapter.pool as never, execute: executeLegacy },
    )).resolves.toEqual({ status: "completed" })
    expect(legacyAdapter.calls.some(sql => sql.includes('SELECT turn."source", turn."executionMode"'))).toBe(false)
    expect(executeLegacy).toHaveBeenCalledOnce()
  })

  it("wires canonical automation mode fencing into the agent-turns worker", async () => {
    const fake = pool({ source: "automation", executionMode: null })
    const execute = vi.fn()
    let processor: typeof bullMqMocks.processor
    bullMqMocks.queueConstructor.mockImplementation(() => ({ add: vi.fn(), getJob: vi.fn().mockResolvedValue(undefined), close: vi.fn() }))
    bullMqMocks.workerConstructor.mockImplementation((_name, handler) => {
      processor = handler
      return { close: vi.fn().mockResolvedValue(undefined) }
    })
    try {
      const queue = createTurnQueue({ pool: fake.pool as never, execute })
      await expect(processor?.({ data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 }))
        .rejects.toMatchObject({ code: "automation_mode_not_canonical" })
      expect(fake.calls).toHaveLength(1)
      await queue.close()
    } finally {
      bullMqMocks.queueConstructor.mockReset()
      bullMqMocks.workerConstructor.mockReset()
    }
  })

  it("executes only after ownership and releases the lease on a terminal result", async () => {
    const fake = pool()
    const registry = new TurnExecutionRegistry()
    const execute = vi.fn().mockResolvedValue({ status: "completed" })
    const result = await runTurnJob({ data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 }, { pool: fake.pool, execute, active: registry })
    expect(result).toEqual({ status: "completed" })
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ lease, signal: expect.any(AbortSignal) }))
    expect(registry.size).toBe(0)
    expect(fake.calls.some(sql => containsSql(sql, 'SET "status" = $5'))).toBe(true)
  })

  it("releases a resolved context-admission failure as failed without requeueing or retrying", async () => {
    const fake = pool()
    const execute = vi.fn().mockResolvedValue({ status: "failed", errorCode: "context_estimate_exceeded" })

    await expect(runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute },
    )).resolves.toEqual({ status: "failed", errorCode: "context_estimate_exceeded" })

    expect(execute).toHaveBeenCalledTimes(1)
    const release = fake.queries.find(([sql]) => containsSql(sql, 'SET "status" = $5'))
    expect(release?.[1]?.[4]).toBe("failed")
    expect(fake.queries.some(([sql, params]) => containsSql(sql, 'SET "status" = $5') && params?.[4] === "queued")).toBe(false)
    expect(fake.queries.some(([sql, params]) => sql.includes('INSERT INTO "agent_outbox"') && params?.[1] === "agent.turn.dlq")).toBe(false)
  })

  it("requeues a pause-fenced execution without consuming a queue retry or writing a dead letter", async () => {
    const fake = pool()
    const execute = vi.fn(async () => { throw new SessionPauseRequestedError() })

    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 4 },
      { pool: fake.pool, execute },
    )

    expect(result).toEqual({ status: "requeued", reasonCode: "session_pause_requested" })
    expect(fake.queries.some(([sql, params]) => sql.includes('INSERT INTO "agent_outbox"') && params?.[1] === "agent.turn.dlq")).toBe(false)
    expect(fake.calls.some(sql => containsSql(sql, 'SET "status" = \'queued\''))).toBe(true)
  })

  it("keeps an unconfirmed provider result retryable without DLQ terminalization at the attempt limit", async () => {
    const fake = pool()
    const error = new ProviderResultUnknownTerminalError(null)
    const release = vi.fn(async () => true)
    leaseReleaseObservation.calls.length = 0
    leaseReleaseObservation.override = release
    try {
      await expect(runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 4 },
        { pool: fake.pool, execute: vi.fn().mockRejectedValue(error) },
      )).rejects.toBe(error)
      expect(release).toHaveBeenCalledOnce()
      expect(leaseReleaseObservation.calls.at(-1)?.[2]).toBe("queued")
      expect(fake.queries.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"') && sql.includes("agent.turn.dlq"))).toBe(false)
    } finally {
      leaseReleaseObservation.override = undefined
      leaseReleaseObservation.calls.length = 0
    }
  })

  it("durably requeues a committed steering refresh on the exhausted Bull attempt", async () => {
    const fake = pool()
    const refreshCommitted = new TurnQuestionSteeringRefreshCommittedError()
    const execute = vi.fn(async () => { throw refreshCommitted })

    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 4 },
      { pool: fake.pool, execute },
    )

    expect(result).toEqual({ status: "requeued", reasonCode: "question_steering_refresh_committed" })
    expect(execute).toHaveBeenCalledOnce()
    expect(fake.calls.some(sql => sql.includes("agent.turn.dlq"))).toBe(false)
    const release = fake.queries.find(([sql]) => containsSql(sql, 'SET "status" = $5'))
    expect(release?.[1]?.[4]).toBe("queued")
    expect(containsSql(release?.[0] ?? "", 'WHERE "id" = $1 AND "sessionId" = $2 AND "leaseOwnerId" = $3 AND "leaseVersion" = $4'))
      .toBe(true)
    expect(release?.[0]).toMatch(/"userId"\s*=\s*\$7\s+AND\s+"leaseExpiresAt"\s*>\s*\$6/)
  })

  it("does not exempt unrelated state refresh retries from the exhausted-attempt DLQ", async () => {
    const fake = pool()
    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 4 },
      { pool: fake.pool, execute: vi.fn(async () => { throw new TurnStateRefreshRetryError() }) },
    )
    expect(result).toEqual({ status: "dead_lettered", reasonCode: "max_retries_exhausted" })
    expect(fake.queries.some(([sql, params]) => sql.includes('INSERT INTO "agent_outbox"') && params?.[1] === "agent.turn.dlq")).toBe(true)
    expect(fake.queries.some(([sql, params]) => containsSql(sql, 'SET "status" = $5') && params?.[4] === "queued")).toBe(false)
  })

  it("releases the turn after canonical runtime persists a user wait", async () => {
    const fake = waitingPool()
    const execute = vi.fn(async () => {
      fake.persistWait()
      return { status: "waiting_for_user" as const }
    })
    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute },
    )
    expect(result).toEqual({ status: "waiting_for_user" })
    expect(fake.state).toEqual({ turnStatus: "waiting_for_user", leaseOwnerId: null, leaseVersion: 1 })
    expect(fake.calls.some(sql => containsSql(sql, '"status" = \'in_progress\' OR ("status" = \'waiting_for_user\' AND $5 = \'waiting_for_user\')'))).toBe(true)
  })

  it("releases the turn after canonical runtime persists an approval wait", async () => {
    const fake = waitingPool()
    const execute = vi.fn(async () => {
      fake.persistWait("waiting_for_approval")
      return { status: "waiting_for_approval" as const }
    })
    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute },
    )
    expect(result).toEqual({ status: "waiting_for_approval" })
    expect(fake.state).toEqual({ turnStatus: "waiting_for_approval", leaseOwnerId: null, leaseVersion: 1 })
    expect(fake.calls.some(sql => containsSql(sql, '"status" = \'waiting_for_approval\' AND $5 = \'waiting_for_approval\''))).toBe(true)
  })

  it("fences duplicate concurrent delivery before either executor can run twice", async () => {
    let claimed = false
    const clients = [] as Array<{ query: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }>
    const concurrentPool = {
      connect: vi.fn(async () => {
        const client = {
          query: vi.fn(async (sql: string) => {
            if (containsSql(sql, `SET "status" = 'in_progress'`)) {
              if (claimed) return { rows: [], rowCount: 0 }
              claimed = true
              return { rows: [{ ...lease, id: lease.turnId, leaseOwnerId: lease.ownerId }], rowCount: 1 }
            }
            return { rows: [], rowCount: 1 }
          }),
          release: vi.fn(),
        }
        clients.push(client)
        return client
      }),
    }
    const execute = vi.fn(async () => ({ status: "completed" as const }))

    const results = await Promise.all([
      runTurnJob({ data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 }, { pool: concurrentPool as never, execute }),
      runTurnJob({ data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_2" }, attemptsMade: 0 }, { pool: concurrentPool as never, execute }),
    ])

    expect(results).toContainEqual({ status: "skipped", reasonCode: "lease_not_available" })
    expect(results).toContainEqual({ status: "completed" })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(clients).toHaveLength(4)
  })

  it("releases a claimed Turn when dispatch bookkeeping fails", async () => {
    const fake = pool()
    const connect = fake.pool.connect as ReturnType<typeof vi.fn>
    const bookkeepingError = new Error("outbox update failed")
    const claimClient = {
      query: vi.fn(async (sql: string) => {
        fake.calls.push(sql)
        return { rows: [{ ...lease, id: lease.turnId, leaseOwnerId: lease.ownerId }], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const bookkeepingClient = {
      query: vi.fn(async () => { throw bookkeepingError }),
      release: vi.fn(),
    }
    connect.mockResolvedValueOnce(claimClient).mockResolvedValueOnce(bookkeepingClient)
    const execute = vi.fn()

    await expect(runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute },
    )).rejects.toBe(bookkeepingError)

    expect(execute).not.toHaveBeenCalled()
    expect(bookkeepingClient.release).toHaveBeenCalledOnce()
    expect(fake.calls.some(sql => containsSql(sql, 'SET "status" = $5'))).toBe(true)
  })

  it("uses the atomic wait handoff before ordinary lease release", async () => {
    const fake = pool()
    const execute = vi.fn().mockResolvedValue({ status: "waiting_for_dependency", waitId: "wait-1" })
    const waitHandoff = vi.fn().mockResolvedValue({ handoff: "suspended" })
    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute, waitHandoff, now: () => new Date("2026-09-01T00:00:30.000Z") },
    )
    expect(result).toEqual({ status: "waiting_for_dependency", waitId: "wait-1" })
    expect(waitHandoff).toHaveBeenCalledWith(expect.objectContaining({ waitId: "wait-1", lease }))
    expect(fake.calls.some(sql => containsSql(sql, 'SET "status" = $5'))).toBe(false)
  })

  it("routes a server Root budget wait only to its dedicated handoff", async () => {
    const fake = pool()
    const execute = vi.fn().mockResolvedValue({ status: "waiting_for_dependency", waitId: "wait-root", waitKind: "root_budget" })
    const genericHandoff = vi.fn().mockResolvedValue(undefined)
    const rootBudgetHandoff = vi.fn().mockResolvedValue(undefined)
    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute, waitHandoff: genericHandoff, rootBudgetWaitHandoff: rootBudgetHandoff,
        now: () => new Date("2026-09-01T00:00:30.000Z") },
    )
    expect(result).toEqual({ status: "waiting_for_dependency", waitId: "wait-root", waitKind: "root_budget" })
    expect(rootBudgetHandoff).toHaveBeenCalledWith(expect.objectContaining({ waitId: "wait-root", lease }))
    expect(genericHandoff).not.toHaveBeenCalled()
    expect(fake.calls.some(sql => containsSql(sql, 'SET "status" = $5'))).toBe(false)
  })

  it("records malformed payloads and never calls the executor", async () => {
    const fake = pool()
    const execute = vi.fn()
    const result = await runTurnJob({ data: { turnId: "turn_1", sessionId: "session_1", secret: "private" } as never, attemptsMade: 4 }, { pool: fake.pool, execute })
    expect(result).toEqual({ status: "dead_lettered", reasonCode: "schema_invalid_payload" })
    expect(execute).not.toHaveBeenCalled()
    expect(fake.calls.some((sql) => sql.includes('INSERT INTO "agent_outbox"'))).toBe(true)
  })

  it("passes the shared root signal and returns interrupted without lease-loss requeue", async () => {
    const fake = pool()
    const interrupts = new RootAbortControllerRegistry()
    const execute = vi.fn(async ({ lease: current, signal }: { lease: TurnLease; signal: AbortSignal }) => {
      interrupts.stop({ userId: current.userId, sessionId: current.sessionId, turnId: current.turnId }, "user_stop")
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
      return { status: "interrupted" as const }
    })
    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute, interrupts },
    )
    expect(result).toEqual({ status: "interrupted" })
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(interrupts.size).toBe(0)
    expect(fake.calls.some(sql => containsSql(sql, 'SET "status" = $5'))).toBe(true)
  })

  it("polls the durable Stop marker and aborts an active Turn across Worker processes", async () => {
    const fake = pool()
    let probeCalls = 0
    const isInterrupted = vi.fn(async () => {
      probeCalls += 1
      return probeCalls >= 2
    })
    const execute = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<TurnExecutionResult>((_resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    }))

    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute, isInterrupted, interruptPollMs: 1 },
    )

    expect(result).toEqual({ status: "interrupted", summary: "Turn stopped by a persisted interrupt" })
    expect(isInterrupted).toHaveBeenCalledTimes(2)
    expect(fake.calls.some(sql => containsSql(sql, 'SET "status" = $5'))).toBe(true)
  })

  it("preserves execution semantics when the durable Stop probe rejects", async () => {
    const fake = pool()
    const isInterrupted = vi.fn().mockRejectedValue(new Error("status probe unavailable"))
    const execute = vi.fn().mockResolvedValue({ status: "completed" as const })

    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute, isInterrupted, interruptPollMs: 1 },
    )

    expect(result).toEqual({ status: "completed" })
    expect(execute).toHaveBeenCalledOnce()
    expect(isInterrupted).toHaveBeenCalledOnce()
  })

  it("preserves execution semantics when the durable Stop probe returns a non-boolean", async () => {
    const fake = pool()
    const isInterrupted = vi.fn().mockResolvedValue("interrupted" as never)
    const execute = vi.fn().mockResolvedValue({ status: "completed" as const })

    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute, isInterrupted, interruptPollMs: 1 },
    )

    expect(result).toEqual({ status: "completed" })
    expect(execute).toHaveBeenCalledOnce()
    expect(isInterrupted).toHaveBeenCalledOnce()
  })

  it("validates the poll interval before creating a root or claiming a lease", async () => {
    const fake = pool()
    const interrupts = new RootAbortControllerRegistry()
    await expect(runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute: vi.fn(), interrupts, interruptPollMs: 0 },
    )).rejects.toThrow(/Turn interrupt poll interval/)
    expect(interrupts.size).toBe(0)
    expect(fake.pool.connect).not.toHaveBeenCalled()
  })

  it("cleans the cross-process probe timer after a Turn completes", async () => {
    vi.useFakeTimers()
    try {
      const fake = pool()
      const isInterrupted = vi.fn().mockResolvedValue(false)
      const result = await runTurnJob(
        { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
        { pool: fake.pool, execute: vi.fn().mockResolvedValue({ status: "completed" as const }), isInterrupted, interruptPollMs: 10 },
      )
      const callsAtCleanup = isInterrupted.mock.calls.length
      await vi.advanceTimersByTimeAsync(100)
      expect(result).toEqual({ status: "completed" })
      expect(isInterrupted).toHaveBeenCalledTimes(callsAtCleanup)
    } finally {
      vi.useRealTimers()
    }
  })

  it("requeues a resume fence drift with an identifiable error and DLQs it at the existing limit", async () => {
    const first = pool()
    const error = new Error(COGNITIVE_AGENDA_RESUME_FENCE_INVALID)
    await expect(runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: first.pool, execute: vi.fn().mockRejectedValue(error) },
    )).rejects.toBe(error)
    expect(first.calls.some(sql => containsSql(sql, 'SET "status" = $5'))).toBe(true)

    const terminal = pool()
    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 4 },
      { pool: terminal.pool, execute: vi.fn().mockRejectedValue(error) },
    )
    expect(result).toEqual({ status: "dead_lettered", reasonCode: "max_retries_exhausted" })
    expect(terminal.calls.some(sql => sql.includes('INSERT INTO "agent_outbox"'))).toBe(true)
  })

  it("requeues a stale Turn runner without cancelling still-running child tasks", async () => {
    const state = {
      status: "queued",
      ownerId: null as string | null,
      leaseVersion: 0,
      childStatus: "running",
      childInterruptRequestedAt: null as Date | null,
    }
    const queries: Array<[string, unknown[] | undefined]> = []
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queries.push([sql, params])
        if (containsSql(sql, `SET "status" = 'in_progress'`)) {
          state.status = "in_progress"
          state.ownerId = String(params?.[2])
          state.leaseVersion += 1
          const startedAt = params?.[3] as Date
          return { rows: [{ ...lease, id: lease.turnId, leaseOwnerId: state.ownerId, leaseVersion: state.leaseVersion,
            leaseStartedAt: startedAt, leaseExpiresAt: new Date(startedAt.getTime() + Number(params?.[4])) }], rowCount: 1 }
        }
        if (containsSql(sql, `SET "leaseExpiresAt" = LEAST`)) return { rows: [], rowCount: 0 }
        if (containsSql(sql, `SET "leaseOwnerId" = NULL, "leaseExpiresAt" = $5`)) return { rows: [], rowCount: 0 }
        if (sql.includes(`SELECT "status" FROM "agent_turns"`)) return { rows: [{ status: state.status }], rowCount: 1 }
        return { rows: [{ ...lease, id: lease.turnId, userId: "user_1" }], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const fakePool = { connect: vi.fn().mockResolvedValue(client) }
    let runnerSignal: AbortSignal | undefined
    const execute = vi.fn(({ signal }: { signal: AbortSignal }) => {
      // A later Worker owns the same Turn before this runner's next heartbeat.
      state.ownerId = "owner_2"
      state.leaseVersion = 2
      runnerSignal = signal
      return new Promise<TurnExecutionResult>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    })

    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fakePool, execute, heartbeatMs: 1 },
    )

    expect(result).toEqual({ status: "requeued", reasonCode: "lease_lost" })
    expect(runnerSignal?.aborted).toBe(true)
    const oldLeaseExpirations = queries.filter(([sql]) => containsSql(sql, `SET "leaseOwnerId" = NULL, "leaseExpiresAt" = $5`))
    expect(oldLeaseExpirations.length).toBeGreaterThan(0)
    for (const [sql, params] of oldLeaseExpirations) {
      expect(containsSql(sql, `WHERE "id" = $1 AND "sessionId" = $2 AND "leaseOwnerId" = $3 AND "leaseVersion" = $4`)).toBe(true)
      expect(params?.slice(0, 4)).toEqual(["turn_1", "session_1", "owner_1", 1])
    }
    expect(state).toMatchObject({ ownerId: "owner_2", leaseVersion: 2, childStatus: "running", childInterruptRequestedAt: null })
    expect(queries.some(([sql]) => sql.includes(`"sub_agent_tasks"`))).toBe(false)
  })

  it("converges a durable interrupted Turn after heartbeat renewal is fenced", async () => {
    const fake = interruptedAfterHeartbeatPool()
    const execute = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<TurnExecutionResult>((_resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    }))
    const result = await runTurnJob(
      { data: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptsMade: 0 },
      { pool: fake.pool, execute, heartbeatMs: 1 },
    )

    expect(result).toEqual({ status: "interrupted", summary: "Turn stopped by a persisted interrupt" })
    const statusRead = fake.calls.find(([sql]) => sql.includes('SELECT "status" FROM "agent_turns"'))
    expect(statusRead?.[1]).toEqual(["turn_1", "session_1", "user_1"])
    expect(fake.calls.some(([sql, params]) => sql.includes("set_config('app.user_id'") && params?.[0] === "user_1")).toBe(true)
    const expiryWrite = fake.calls.find(([sql]) => containsSql(sql, 'SET "leaseOwnerId" = NULL, "leaseExpiresAt" = $5'))
    expect(containsSql(expiryWrite?.[0] ?? "", 'WHERE "id" = $1 AND "sessionId" = $2 AND "leaseOwnerId" = $3 AND "leaseVersion" = $4 AND "status" = \'in_progress\'')).toBe(true)
    expect(expiryWrite?.[1]).toEqual(["turn_1", "session_1", "owner_1", 1, expect.any(Date)])
    expect(fake.calls.some(([sql]) => containsSql(sql, 'SET "status" = $5'))).toBe(true)
  })
})
