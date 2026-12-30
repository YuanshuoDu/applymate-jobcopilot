import { createHash } from "node:crypto"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE } from "@jobcopilot/shared"
import { DelayedError, Job, QueueKeys, UnrecoverableError, type MinimalQueue, type Processor, type WorkerOptions } from "bullmq"
import type pg from "pg"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC as TOPIC,
} from "./root-task-history-eligible-owner-build-intent.js"
import {
  bindRootTaskHistoryEligibleOwnerBuildJob, restoreRootTaskHistoryEligibleOwnerBuildJobBinding,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_LOCK_MS as LOCK_MS,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME as QUEUE,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME as V3_QUEUE,
  ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE as V3_MODE,
  type RootTaskHistoryEligibleOwnerBuildJobBinding,
} from "./root-task-history-eligible-owner-build-job.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 } from "./root-task-history-eligible-owner-build-job-wire.js"
import { startRootTaskHistoryEligibleOwnerBuildWorker } from "./root-task-history-eligible-owner-build-worker.js"
import { EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS, rootTaskHistoryExplicitObjectiveTurnPredicate } from "../runtime/context/root-task-history-origin.js"

const transport = vi.hoisted(() => ({
  redis: { disconnect: vi.fn() },
  registered: vi.fn<(queue: string, process: Processor<unknown, unknown>, options: WorkerOptions) => void>(),
  ready: vi.fn(async () => undefined), run: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined), on: vi.fn(),
}))
vi.mock("../redis.js", () => ({ redisConnection: transport.redis }))
vi.mock("bullmq", async actual => ({
  ...await actual<typeof import("bullmq")>(),
  Worker: class {
    constructor(queue: string, process: Processor<unknown, unknown>, options: WorkerOptions) { transport.registered(queue, process, options) }
    on = transport.on
    waitUntilReady = transport.ready
    run = transport.run
    close = transport.close
  },
}))

const producer = vi.hoisted(() => ({ begin: vi.fn(), page: vi.fn(), read: vi.fn() }))
vi.mock("../runtime/context/root-task-history-eligible-coverage-checkpoint.js", () => ({
  beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint: producer.begin,
  readRootTaskHistoryEligibleCoverageCheckpoint: producer.read,
}))
vi.mock("../runtime/context/root-task-history-eligible-coverage-step.js", () => ({
  runRootTaskHistoryEligibleCoverageStep: producer.page,
}))

const scope = { userId: "owner_fixture" }
const owner = { ...scope, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
const token = "worker_fixture:17"
const sessionId = "planning_session_fixture"
const bootstrap = { kind: "bootstrap", expectedConsentVersion: 4 } as const
const advance = { ...bootstrap, kind: "advance", expectedSourceGeneration: "1" } as const
const storageError = new Error("fixture database unavailable")

function fixture(intent: typeof bootstrap | typeof advance = bootstrap,
  binding: RootTaskHistoryEligibleOwnerBuildJobBinding = bindRootTaskHistoryEligibleOwnerBuildJob(scope, intent)) {
  const queueKeys = new QueueKeys("bull")
  const queueName = binding.queueName
  const queue = {
    name: queueName, qualifiedName: queueKeys.getQueueQualifiedName(queueName), keys: queueKeys.getKeys(queueName),
    toKey: (part: string) => queueKeys.toKey(queueName, part),
  }
  const job = new Job<unknown, unknown>(queue as MinimalQueue, binding.name, structuredClone(binding.data), {}, binding.id)
  job.token = token
  job.attemptsStarted = 1
  const trace: string[] = []
  let stepNext = false
  const extend = vi.spyOn(job, "extendLock").mockImplementation(async function (this: typeof job, activeToken, duration) {
    expect(this).toBe(job)
    expect([activeToken, duration]).toEqual([token, LOCK_MS])
    trace.push("extend")
    stepNext = true
    return 1
  })
  const park = vi.spyOn(job, "moveToDelayed").mockImplementation(async function (this: typeof job, _timestamp, activeToken) {
    expect(this).toBe(job)
    expect(activeToken).toBe(token)
    trace.push("park")
  })

  const row = {
    topic: TOPIC, id: "agent-outbox-" + binding.id, aggregateId: sessionId, ...scope,
    idempotencyKey: TOPIC + ":" + createHash("sha256").update(JSON.stringify([binding.id, sessionId])).digest("hex"),
    payload: structuredClone(binding.data) as unknown, published: false,
  }
  const state = {
    row, present: true, anchorOpen: true, lookupCommitTag: "COMMIT",
    errorAt: undefined as "lookup" | "anchor" | undefined,
    generation: intent.kind === "advance" ? "1" : undefined as string | undefined,
  }
  const reply = (command: string, rows: ReadonlyArray<Record<string, unknown>> = []) => ({ command, rowCount: rows.length, rows })
  const checkIntent = (sql: string, args: readonly unknown[], locked: boolean) => {
    expect(sql).toContain('session."userId"=$2')
    expect(sql).toContain("current_setting('app.user_id', true)")
    expect(sql).toContain(`intent."payload"->>'schemaVersion'=$6`)
    expect(sql).toContain(`intent."payload"->>'schemaVersion' IS DISTINCT FROM $6`)
    expect(sql).toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$3", "$7"))
    expect(sql).toContain('turn."input"->\'intent\'=$3::jsonb')
    const expected = [row.id, scope.userId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), TOPIC,
      locked ? sessionId : null, ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3, EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS]
    if (locked) {
      expect(sql).toContain('AND session."id"=$5 FOR SHARE OF session')
    } else {
      expect(sql).toContain("AND $5::text IS NULL")
    }
    expect(args).toEqual(expected)
  }
  function clientFor(locked: boolean) {
    const role = locked ? "step" : "lookup"
    const release = vi.fn((_discard?: boolean) => { trace.push(role + ".release") })
    const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
      if (sql === (locked ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY")) {
        trace.push(role + ".begin")
        return reply("BEGIN")
      }
      if (sql === "SELECT set_config($1, $2, true) AS owner") {
        expect(args).toEqual(["app.user_id", scope.userId])
        trace.push(role + ".tenant")
        return reply("SELECT", [{ owner: args[1] }])
      }
      if (sql.includes('FROM "agent_outbox" AS intent')) {
        checkIntent(sql, args, locked)
        trace.push(locked ? "anchor" : "intent")
        if (state.errorAt === (locked ? "anchor" : "lookup")) throw storageError
        return reply("SELECT", state.present && state.anchorOpen ? [row] : [])
      }
      if (sql === "COMMIT" || sql === "ROLLBACK") {
        trace.push(role + "." + sql.toLowerCase())
        return reply(!locked && sql === "COMMIT" ? state.lookupCommitTag : sql)
      }
      if (!locked) throw new Error("Unexpected read-only fixture query")
      if (sql.startsWith("SELECT pg_current_xact_id()")) return reply("SELECT", [{ xid8: "481516" }])
      if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
        const chronology = args[0] === ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE
        expect(args).toEqual(chronology ? [ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE, scope.userId] : [scope.userId])
        trace.push(chronology ? "chronology" : "consent-lock")
        return reply("SELECT")
      }
      if (sql.includes('FROM "User"')) {
        expect(args).toEqual([scope.userId])
        trace.push("consent")
        return reply("SELECT", [{ id: scope.userId, agentTaskHistoryMemoryEnabled: true, agentTaskHistoryMemoryConsentVersion: 4 }])
      }
      if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) {
        expect(sql).toContain("FOR UPDATE")
        trace.push("generation")
        return reply("SELECT", state.generation ? [{ ...owner, generation: state.generation }] : [])
      }
      if (sql.startsWith('INSERT INTO "agent_root_history_eligible_source_generations"')) {
        trace.push("generation.insert")
        state.generation = "1"
        return reply("INSERT", [{ ...owner, generation: state.generation }])
      }
      throw new Error("Unexpected build fixture query")
    })
    return { client: { query, release } as unknown as pg.PoolClient, release }
  }
  const lookup = clientFor(false), step = clientFor(true)
  const pool = { connect: vi.fn(async () => {
    const next = stepNext ? step : lookup
    stepNext = false
    return next.client
  }) }
  return { job, pool, trace, extend, park, lookup, step, state }
}

function registeredProcessor() {
  const first = transport.registered.mock.calls[0]
  if (!first) throw new Error("No private Worker was registered")
  return first[1]
}

function exactV3Binding() {
  const nativeStartEventId = "fixture-turn-started"
  const binding = restoreRootTaskHistoryEligibleOwnerBuildJobBinding({
    ...scope, ...bootstrap, schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3, semanticsVersion: 3,
    sourceSessionId: sessionId, sourceTurnId: "fixture-turn", sourceRootTaskId: "fixture-root",
    nativeStartEventId, nativeStartEventIdempotencyKey: "turn:fixture-turn:event:turn-started",
    nativeStartOutboxId: "agent-outbox-" + nativeStartEventId, nativeStartOutboxTopic: "agent.events",
    nativeStartOutboxIdempotencyKey: "agent-event:" + nativeStartEventId, startWitnessEventId: "fixture-witness", startWitnessXid8: "481516",
  })
  if (!binding) throw new Error("Missing v3 fixture binding")
  expect(binding.queueName).toBe(V3_QUEUE)
  return binding
}

beforeEach(() => {
  vi.clearAllMocks()
  producer.begin.mockReset()
  producer.page.mockReset()
  producer.read.mockReset()
})
afterEach(() => vi.restoreAllMocks())

describe("private owner-history Worker", () => {
  it("only starts for the existing default or the exact private explicit v3 mode", async () => {
    const { pool } = fixture()
    const foreign = true as unknown as typeof V3_MODE
    await expect(startRootTaskHistoryEligibleOwnerBuildWorker(pool, foreign)).rejects.toThrow("root_task_history_owner_build_mode_invalid")
    expect(transport.registered).not.toHaveBeenCalled()
    expect(pool.connect).not.toHaveBeenCalled()
  })

  it.each([undefined, V3_MODE] as const)("rejects an exact cross-mode delivery before tenant reads (%s)", async mode => {
    const db = mode ? fixture() : fixture(bootstrap, exactV3Binding())
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(db.pool, mode)
    try {
      await expect(registeredProcessor()(db.job, token)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(db.pool.connect).not.toHaveBeenCalled()
      expect(db.extend).not.toHaveBeenCalled()
    } finally { await worker.close() }
  })

  it.each([undefined, V3_MODE] as const)("rejects an exact envelope on the wrong queue before tenant reads (%s)", async mode => {
    const db = mode ? fixture(bootstrap, exactV3Binding()) : fixture()
    Object.defineProperty(db.job, "queueName", { value: mode ? QUEUE : V3_QUEUE })
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(db.pool, mode)
    try {
      await expect(registeredProcessor()(db.job, token)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(db.pool.connect).not.toHaveBeenCalled()
      expect(db.extend).not.toHaveBeenCalled()
    } finally { await worker.close() }
  })

  it("gives the exact privately selected v3 processor the committed intent and the original Job", async () => {
    const db = fixture(bootstrap, exactV3Binding())
    db.extend.mockResolvedValueOnce(0)
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(db.pool, V3_MODE)
    try {
      expect(transport.registered).toHaveBeenCalledExactlyOnceWith(V3_QUEUE, expect.any(Function), expect.objectContaining({
        connection: transport.redis, autorun: false, concurrency: 1, lockDuration: LOCK_MS,
      }))
      await expect(registeredProcessor()(db.job, token)).rejects.toThrow("root_task_history_owner_build_lock_unconfirmed")
      expect(db.trace).toEqual(["lookup.begin", "lookup.tenant", "intent", "lookup.commit", "lookup.release"])
      expect(db.extend).toHaveBeenCalledExactlyOnceWith(token, LOCK_MS)
      expect(db.pool.connect).toHaveBeenCalledOnce()
    } finally { await worker.close() }
  })

  it("uses the shared Redis and closes only its own single-concurrency Worker, once", async () => {
    const { pool } = fixture()
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(pool)
    expect(transport.registered).toHaveBeenCalledExactlyOnceWith(QUEUE, expect.any(Function), expect.objectContaining({
      connection: transport.redis, autorun: false, concurrency: 1, lockDuration: LOCK_MS,
    }))
    expect(transport.ready).toHaveBeenCalledOnce()
    expect(transport.run).toHaveBeenCalledOnce()
    expect(pool.connect).not.toHaveBeenCalled()
    const closing = worker.close()
    expect(worker.close()).toBe(closing)
    await closing
    expect(transport.close).toHaveBeenCalledExactlyOnceWith()
    expect(transport.redis.disconnect).not.toHaveBeenCalled()
  })

  it("closes a partially started Worker and preserves the readiness failure", async () => {
    const { pool } = fixture()
    const failure = new Error("fixture Worker startup")
    transport.ready.mockRejectedValueOnce(failure)

    await expect(startRootTaskHistoryEligibleOwnerBuildWorker(pool)).rejects.toBe(failure)
    expect(transport.on).toHaveBeenCalledWith("error", expect.any(Function))
    expect(transport.run).not.toHaveBeenCalled()
    expect(transport.close).toHaveBeenCalledExactlyOnceWith()
    expect(transport.redis.disconnect).not.toHaveBeenCalled()
  })

  it("releases the owned Worker on a fatal run-loop rejection and keeps the diagnostic fixed", async () => {
    const { pool } = fixture()
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    transport.run.mockRejectedValueOnce(new Error("fixture private failure detail"))

    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(pool)
    await vi.waitFor(() => expect(transport.close).toHaveBeenCalledOnce())
    await worker.close()
    expect(transport.close).toHaveBeenCalledExactlyOnceWith()
    expect(log).toHaveBeenCalledExactlyOnceWith("[root-task-history-owner-build] worker loop failed")
    expect(transport.redis.disconnect).not.toHaveBeenCalled()
  })

  it.each([
    { name: "unrelated" }, { id: "forged" }, { queueName: "agent-turns" }, { repeatJobKey: "repeat" },
    { attemptsStarted: 0 }, { attemptsStarted: Number.MAX_SAFE_INTEGER + 1 },
  ])("rejects malformed delivery metadata before the primary pool", async drift => {
    const db = fixture()
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(db.pool)
    try {
      for (const [key, value] of Object.entries(drift)) Object.defineProperty(db.job, key, { value })
      await expect(registeredProcessor()(db.job, token)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(db.pool.connect).not.toHaveBeenCalled()
      expect(db.extend).not.toHaveBeenCalled()
    } finally { await worker.close() }
  })

  it("rejects a mismatched token or a non-closed payload before any tenant read", async () => {
    const db = fixture()
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(db.pool)
    try {
      const process = registeredProcessor()
      for (const invalid of [undefined, "", "0", " worker_fixture:17", "other:17"]) {
        await expect(process(db.job, invalid)).rejects.toThrow("root_task_history_owner_build_lock_unconfirmed")
      }
      db.job.data = { ...db.state.row.payload as object, other: true }
      await expect(process(db.job, token)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(db.pool.connect).not.toHaveBeenCalled()
      expect(db.extend).not.toHaveBeenCalled()
    } finally { await worker.close() }
  })

  it.each([false, true])("accepts an exact committed intent (published = %s) and runs the guarded bootstrap once", async published => {
    const db = fixture()
    db.state.row.published = published
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(db.pool)
    try {
      await expect(registeredProcessor()(db.job, token)).resolves.toEqual({ status: "bootstrapped", replayed: false })
      expect(db.trace).toEqual([
        "lookup.begin", "lookup.tenant", "intent", "lookup.commit", "lookup.release", "extend",
        "step.begin", "step.tenant", "chronology", "consent-lock", "consent", "anchor",
        "generation", "generation.insert", "consent", "generation", "step.commit", "step.release",
      ])
      expect(db.lookup.release).toHaveBeenCalledExactlyOnceWith(false)
      expect(db.step.release).toHaveBeenCalledExactlyOnceWith(false)
      expect(db.park).not.toHaveBeenCalled()
    } finally { await worker.close() }
  })

  it.each(["missing row", "mismatched payload"])("rejects a %s before the build transaction", async scenario => {
    const db = fixture()
    if (scenario === "missing row") db.state.present = false
    else db.state.row.payload = { ...db.state.row.payload as object, userId: "different_fixture" }
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(db.pool)
    try {
      await expect(registeredProcessor()(db.job, token)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(db.pool.connect).toHaveBeenCalledOnce()
      expect(db.extend).not.toHaveBeenCalled()
      expect(db.park).not.toHaveBeenCalled()
    } finally { await worker.close() }
  })

  it("rolls back without builds or delays when the Session exits after the initial exact read", async () => {
    const db = fixture()
    db.lookup.release.mockImplementationOnce(() => {
      db.trace.push("lookup.release")
      db.state.anchorOpen = false
    })
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(db.pool)
    try {
      await expect(registeredProcessor()(db.job, token)).resolves.toEqual({ status: "unavailable" })
      expect(db.trace.slice(-6)).toEqual(["chronology", "consent-lock", "consent", "anchor", "step.rollback", "step.release"])
      expect(db.state.generation).toBeUndefined()
      expect(producer.begin).not.toHaveBeenCalled()
      expect(db.park).not.toHaveBeenCalled()
    } finally { await worker.close() }
  })

  it("parks the original Job once with its token after the guarded producer page commits", async () => {
    const db = fixture(advance)
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(db.pool)
    const checkpoint = { ...owner, sourceGeneration: "1", revision: "7", phase: "session_scan" }
    producer.begin.mockResolvedValueOnce({ status: "exact", replayed: true, checkpoint })
    producer.page.mockResolvedValueOnce({ status: "advanced", scanned: 1, inserted: 1, exact: 0, ineligible: 0 })
    producer.read.mockResolvedValueOnce({ status: "exact", checkpoint: { ...checkpoint, revision: "8" } })
    vi.spyOn(Date, "now").mockReturnValue(10_000)
    try {
      await expect(registeredProcessor()(db.job, token)).rejects.toBeInstanceOf(DelayedError)
      expect(producer.page).toHaveBeenCalledExactlyOnceWith(db.step.client, scope.userId, expect.any(Object), owner.semanticsVersion)
      expect(db.trace.slice(-3)).toEqual(["step.commit", "step.release", "park"])
      expect(db.park).toHaveBeenCalledExactlyOnceWith(10_500, token)
      expect(db.extend).toHaveBeenCalledExactlyOnceWith(token, LOCK_MS)
    } finally { await worker.close() }
  })

  it.each(["lookup", "anchor"] as const)("propagates operational %s errors for ordinary retry", async errorAt => {
    const db = fixture()
    db.state.errorAt = errorAt
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(db.pool)
    try {
      const process = registeredProcessor()
      await expect(process(db.job, token)).rejects.toBe(storageError)
      const phase = errorAt === "lookup" ? "lookup" : "step"
      expect(db.trace.slice(-2)).toEqual([phase + ".rollback", phase + ".release"])
      expect(db.state.generation).toBeUndefined()
      expect(db.park).not.toHaveBeenCalled()

      db.state.errorAt = undefined
      db.job.attemptsStarted += 1
      await expect(process(db.job, token)).resolves.toEqual({ status: "bootstrapped", replayed: false })
    } finally { await worker.close() }
  })

  it("discards the lookup connection when COMMIT is ambiguous and leaves the delivery retryable", async () => {
    const db = fixture()
    db.state.lookupCommitTag = "ROLLBACK"
    const worker = await startRootTaskHistoryEligibleOwnerBuildWorker(db.pool)
    try {
      await expect(registeredProcessor()(db.job, token)).rejects.toThrow("root_task_history_owner_build_intent_read_unconfirmed")
      expect(db.lookup.release).toHaveBeenCalledExactlyOnceWith(true)
      expect(db.pool.connect).toHaveBeenCalledOnce()
      expect(db.extend).not.toHaveBeenCalled()
    } finally { await worker.close() }
  })
})
