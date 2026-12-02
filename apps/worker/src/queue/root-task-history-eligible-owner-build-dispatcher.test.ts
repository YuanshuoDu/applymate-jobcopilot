import { createHash } from "node:crypto"
import type { Job } from "bullmq"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  bindRootTaskHistoryEligibleOwnerBuildJob,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
  type RootTaskHistoryEligibleOwnerBuildJobData,
} from "./root-task-history-eligible-owner-build-job.js"

const relayMocks = vi.hoisted(() => ({ read: vi.fn(), authorize: vi.fn(), verify: vi.fn() }))
vi.mock("../redis.js", () => ({ redisConnection: {} }))
vi.mock("./root-task-history-eligible-owner-build-intent.js", () => ({
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC: "agent.root-task-history.owner-build.intent.v1",
  readRootTaskHistoryEligibleOwnerBuildIntent: relayMocks.read,
  authorizeRootTaskHistoryEligibleOwnerBuildPublication: relayMocks.authorize,
  verifyLockedRootTaskHistoryEligibleOwnerBuildIntent: relayMocks.verify,
}))
import {
  startRootTaskHistoryEligibleOwnerBuildDispatcher as start,
  type RootTaskHistoryEligibleOwnerBuildDispatcherOptions,
} from "./root-task-history-eligible-owner-build-dispatcher.js"

const topic = "agent.root-task-history.owner-build.intent.v1"
const timestamp = (n: number) => `2026-12-01T10:00:00.${String(n).padStart(6, "0")}Z`
const bindingFor = (userId: string, generation = "9007199254740993") => bindRootTaskHistoryEligibleOwnerBuildJob(
  { userId }, { kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: generation },
)
function nominationRow(userId: string, jobId: string, micros: number, id = `agent-outbox-${jobId}`) {
  return { userId, jobId, createdAt: timestamp(micros), id }
}

function nominationPort(select: (after: readonly unknown[], limit: number) => readonly unknown[]) {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = []
  const client = {
    query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      calls.push({ sql, values })
      if (sql.startsWith("BEGIN")) return { command: "BEGIN", rows: [], rowCount: 0 }
      if (sql.startsWith("SELECT ") && sql.includes("public.nominate_agent_owner_history_builds(")) {
        const rows = select(values, Number(values[2]))
        return { command: "SELECT", rows, rowCount: rows.length }
      }
      if (sql === "COMMIT" || sql === "ROLLBACK") return { command: sql, rows: [], rowCount: 0 }
      throw new Error("unexpected nomination query")
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn(async () => client) }, client, calls }
}

function fakeQueue(jobs = new Map<string, Job<RootTaskHistoryEligibleOwnerBuildJobData>>()) {
  return {
    jobs,
    waitUntilReady: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
    getJob: vi.fn(async (id: string) => jobs.get(id)),
    add: vi.fn(async (name: string, data: RootTaskHistoryEligibleOwnerBuildJobData, options: { jobId: string }) => {
      const job = { id: options.jobId, name, queueName: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
        repeatJobKey: undefined, data: structuredClone(data) } as unknown as Job<RootTaskHistoryEligibleOwnerBuildJobData>
      jobs.set(options.jobId, job)
      return job
    }),
  }
}

function clock() {
  let tick: (() => void) | undefined
  const timer = { unref: vi.fn() } as unknown as ReturnType<typeof setInterval>
  const setInterval = vi.fn((callback: () => void) => { tick = callback; return timer }) as unknown as typeof globalThis.setInterval
  return { setInterval, clearInterval: vi.fn(), tick: () => tick?.() }
}

function runtimeFixture(select: (after: readonly unknown[], limit: number) => readonly unknown[]) {
  const tenantPool = { connect: vi.fn() }
  const nomination = nominationPort(select)
  const queue = fakeQueue()
  const clockFixture = clock()
  const consumerClose = vi.fn(async () => undefined)
  const startConsumer = vi.fn(async () => ({ close: consumerClose }))
  const options: RootTaskHistoryEligibleOwnerBuildDispatcherOptions = { nominationPool: nomination.pool as never }
  return { tenantPool, nomination, queue, clock: clockFixture, consumerClose, startConsumer, options }
}

beforeEach(() => {
  relayMocks.read.mockReset()
  relayMocks.authorize.mockReset()
  relayMocks.verify.mockReset()
  relayMocks.authorize.mockResolvedValue(true)
  relayMocks.verify.mockResolvedValue(true)
})

describe("owner-history build dispatcher", () => {
  it("uses the dedicated read-only public selector and advances through malformed and duplicate nominations", async () => {
    const first = bindingFor("owner-a"), badOwner = bindingFor("owner-b"), later = bindingFor("owner-c")
    const rows = [nominationRow("owner-a", first.id, 1), nominationRow(" ", badOwner.id, 2),
      nominationRow("owner-a", first.id, 3), nominationRow("owner-c", later.id, 4)]
    const f = runtimeFixture((after, limit) => {
      const afterTime = typeof after[0] === "string" ? after[0] : undefined
      const afterId = typeof after[1] === "string" ? after[1] : undefined
      return rows.filter(row => !afterTime || row.createdAt > afterTime || (row.createdAt === afterTime && row.id > afterId!)).slice(0, limit)
    })
    const published = vi.fn(async (_pool: unknown, _queue: unknown, _scope: { userId: string }, jobId: string) =>
      ({ status: "published" as const, jobId }))
    const deps = { queueFactory: () => f.queue, startConsumer: f.startConsumer, publish: published,
      setInterval: f.clock.setInterval, clearInterval: f.clock.clearInterval, pageSize: 2, pagesPerPoll: 2 } as never
    const dispatcher = await start(f.tenantPool as never, f.options, deps)
    await vi.waitFor(() => expect(published).toHaveBeenCalledTimes(2))
    expect(published.mock.calls.map(([, , scope, jobId]) => [(scope as { userId: string }).userId, jobId])).toEqual([
      ["owner-a", first.id], ["owner-c", later.id],
    ])
    expect(f.nomination.calls.some(({ sql }) => sql.includes("public.nominate_agent_owner_history_builds("))).toBe(true)
    expect(f.nomination.calls.some(({ sql }) => /set_config|FROM "agent_outbox"/.test(sql))).toBe(false)
    expect(f.nomination.calls.filter(({ sql }) => sql.startsWith("BEGIN")).every(({ sql }) => sql.endsWith("READ ONLY"))).toBe(true)
    expect(f.nomination.calls.some(({ values }) => values[0] === timestamp(2) && values[1] === `agent-outbox-${badOwner.id}`)).toBe(true)
    expect(f.tenantPool.connect).not.toHaveBeenCalled()
    await dispatcher.close()
    expect(f.clock.clearInterval).toHaveBeenCalledOnce()
    expect(f.queue.close).toHaveBeenCalledOnce()
    expect(f.consumerClose).toHaveBeenCalledOnce()
  })

  it("rejects a shared or unavailable selector and unwinds the opt-in consumer and Queue", async () => {
    const f = runtimeFixture(() => [])
    await expect(start(f.tenantPool as never, {} as never,
      { startConsumer: f.startConsumer, queueFactory: () => f.queue as never })).rejects.toThrow("owner_history_nomination_resource_invalid")
    await expect(start(f.tenantPool as never, { nominationPool: f.tenantPool } as never,
      { startConsumer: f.startConsumer, queueFactory: () => f.queue as never })).rejects.toThrow("owner_history_nomination_resource_invalid")
    expect(f.startConsumer).not.toHaveBeenCalled()

    const broken = runtimeFixture(() => [])
    broken.nomination.client.query.mockImplementationOnce(async () => { throw new Error("selector unavailable") })
    await expect(start(broken.tenantPool as never, broken.options,
      { startConsumer: broken.startConsumer, queueFactory: () => broken.queue as never })).rejects.toThrow("owner_history_dispatcher_startup_unavailable")
    expect(broken.queue.close).toHaveBeenCalledOnce()
    expect(broken.consumerClose).toHaveBeenCalledOnce()
  })

  it("closes the consumer even when Queue shutdown fails", async () => {
    const f = runtimeFixture(() => [])
    f.queue.close.mockRejectedValueOnce(new Error("queue close failed"))
    const dispatcher = await start(f.tenantPool as never, f.options, { queueFactory: () => f.queue as never,
      startConsumer: f.startConsumer as never, setInterval: f.clock.setInterval, clearInterval: f.clock.clearInterval } as never)
    await expect(dispatcher.close()).rejects.toThrow("queue close failed")
    expect(f.consumerClose).toHaveBeenCalledOnce()
  })

  it("does not overlap scans and drains the in-flight nomination before closing owned handles", async () => {
    const item = bindingFor("owner-drain")
    const f = runtimeFixture((_after, limit) => limit === 1 ? [nominationRow("owner-drain", item.id, 1)] : [nominationRow("owner-drain", item.id, 1)])
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    const publish = vi.fn(async () => { entered(); await blocked; return { status: "published" as const, jobId: item.id } })
    const dispatcher = await start(f.tenantPool as never, f.options, { queueFactory: () => f.queue as never,
      startConsumer: f.startConsumer as never, publish: publish as never,
      setInterval: f.clock.setInterval, clearInterval: f.clock.clearInterval } as never)
    await started
    const scansBeforeTick = f.nomination.calls.filter(({ sql }) => sql.includes("public.nominate_agent_owner_history_builds(")).length
    f.clock.tick()
    await Promise.resolve()
    expect(f.nomination.calls.filter(({ sql }) => sql.includes("public.nominate_agent_owner_history_builds(")).length).toBe(scansBeforeTick)
    const closing = dispatcher.close()
    expect(f.queue.close).not.toHaveBeenCalled()
    expect(f.consumerClose).not.toHaveBeenCalled()
    release()
    await closing
    expect(f.queue.close).toHaveBeenCalledOnce()
    expect(f.consumerClose).toHaveBeenCalledOnce()
  })

  it("recovers a lost Redis acknowledgement after restart through the exact relay", async () => {
    const binding = bindingFor("owner-restart")
    const sessionId = "planning-session"
    const row = { id: `agent-outbox-${binding.id}`, topic, aggregateId: sessionId,
      idempotencyKey: `${topic}:${createHash("sha256").update(JSON.stringify([binding.id, sessionId])).digest("hex")}`,
      payload: binding.data }
    const state = { published: false, loseAddAck: true }
    const jobs = new Map<string, Job<RootTaskHistoryEligibleOwnerBuildJobData>>()
    relayMocks.read.mockImplementation(async (_client: unknown, scope: { userId: string }, jobId: string) =>
      scope.userId === binding.data.userId && jobId === binding.id
        ? { status: "exact", sessionId, publication: state.published ? "published" : "pending", binding }
        : { status: "unavailable" })
    const tenantClient = {
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        if (sql.startsWith("BEGIN")) return { command: "BEGIN", rows: [], rowCount: 0 }
        if (sql === "SELECT set_config($1, $2, true) AS owner") return { command: "SELECT", rows: [{ owner: values[1] }], rowCount: 1 }
        if (sql === "COMMIT" || sql === "ROLLBACK") return { command: sql, rows: [], rowCount: 0 }
        if (sql.includes('FROM "agent_outbox"') && sql.includes("FOR UPDATE")) return {
          command: "SELECT", rows: [{ ...row, published: state.published }], rowCount: 1,
        }
        if (sql.startsWith('UPDATE "agent_outbox"')) {
          const exact = values[0] === row.id && values[1] === topic && values[2] === sessionId && values[3] === row.idempotencyKey
          if (exact) state.published = true
          return { command: "UPDATE", rows: exact ? [{ id: row.id }] : [], rowCount: exact ? 1 : 0 }
        }
        throw new Error("unexpected relay query")
      }),
      release: vi.fn(),
    }
    const tenantPool = { connect: vi.fn(async () => tenantClient) }
    const selector = nominationPort((_after, _limit) => state.published ? [] : [nominationRow(binding.data.userId, binding.id, 1)])
    const makeQueue = () => ({
      ...fakeQueue(jobs), waitUntilReady: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
      add: vi.fn(async (name: string, data: RootTaskHistoryEligibleOwnerBuildJobData, options: { jobId: string }) => {
        const job = { id: options.jobId, name, queueName: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
          repeatJobKey: undefined, data: structuredClone(data) } as unknown as Job<RootTaskHistoryEligibleOwnerBuildJobData>
        jobs.set(options.jobId, job)
        if (state.loseAddAck) { state.loseAddAck = false; throw new Error("lost queue acknowledgement") }
        return job
      }),
    })
    const baseOptions = { nominationPool: selector.pool as never }
    const consumers = vi.fn(async () => ({ close: vi.fn(async () => undefined) }))
    const firstQueue = makeQueue()
    const first = await start(tenantPool as never, baseOptions, { queueFactory: () => firstQueue as never,
      startConsumer: consumers as never, pollMs: 60_000 } as never)
    await vi.waitFor(() => expect(firstQueue.add).toHaveBeenCalledOnce())
    await first.close()
    expect(state.published).toBe(false)
    expect(jobs.has(binding.id)).toBe(true)

    const secondQueue = makeQueue()
    const second = await start(tenantPool as never, baseOptions, { queueFactory: () => secondQueue as never,
      startConsumer: consumers as never, pollMs: 60_000 } as never)
    await vi.waitFor(() => expect(state.published).toBe(true))
    await second.close()
    expect(secondQueue.getJob).toHaveBeenCalledWith(binding.id)
    expect(secondQueue.add).not.toHaveBeenCalled()
    expect(tenantClient.release).toHaveBeenCalled()
  })
})
