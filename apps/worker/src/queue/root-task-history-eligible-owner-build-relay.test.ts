import { createHash } from "node:crypto"
import type { Job } from "bullmq"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { RootTaskHistoryEligibleOwnerBuildIntent } from "../runtime/context/root-task-history-eligible-owner-build-step.js"
import {
  bindRootTaskHistoryEligibleOwnerBuildJob,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME,
  ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE as explicitMode,
  restoreRootTaskHistoryEligibleOwnerBuildJobBinding,
  type RootTaskHistoryEligibleOwnerBuildJobBinding,
  type RootTaskHistoryEligibleOwnerBuildJobData,
} from "./root-task-history-eligible-owner-build-job.js"

import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 } from "./root-task-history-eligible-owner-build-job-wire.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "../runtime/context/root-task-history-origin.js"

const { readIntent, authorize, verifyLocked } = vi.hoisted(() => ({
  readIntent: vi.fn(), authorize: vi.fn(), verifyLocked: vi.fn(),
}))
vi.mock("./root-task-history-eligible-owner-build-intent.js", () => ({
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC: "agent.root-task-history.owner-build.intent.v1",
  readRootTaskHistoryEligibleOwnerBuildIntent: readIntent,
  authorizeRootTaskHistoryEligibleOwnerBuildPublication: authorize,
  verifyLockedRootTaskHistoryEligibleOwnerBuildIntent: verifyLocked,
}))
import { publishRootTaskHistoryEligibleOwnerBuildIntent as publish } from "./root-task-history-eligible-owner-build-relay.js"

const user = { userId: "owner-a" }
const sessionId = "planning-session"
const intent: RootTaskHistoryEligibleOwnerBuildIntent = {
  kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "9007199254740993",
}
const binding = bindRootTaskHistoryEligibleOwnerBuildJob(user, intent)
const topic = "agent.root-task-history.owner-build.intent.v1"
const ADD_OPTIONS = {
  attempts: 3,
  backoff: { type: "exponential", delay: 60_000 },
  removeOnComplete: false,
  removeOnFail: false,
}
type Row = Record<string, unknown>
type Client = { query: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }
type State = { published: boolean; failCommitOnce: boolean; row: Row }

function exactJob(data: RootTaskHistoryEligibleOwnerBuildJobData = binding.data, changes: Record<string, unknown> = {},
  selected: RootTaskHistoryEligibleOwnerBuildJobBinding = binding) {
  return {
    id: selected.id, name: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME,
    queueName: selected.queueName, repeatJobKey: undefined,
    data: structuredClone(data), ...changes,
  } as unknown as Job<RootTaskHistoryEligibleOwnerBuildJobData>
}

function fixture(request: RootTaskHistoryEligibleOwnerBuildJobBinding = binding, name: string = request.queueName) {
  const state: State = {
    published: false, failCommitOnce: false,
    row: { id: `agent-outbox-${request.id}`, topic, aggregateId: sessionId,
      idempotencyKey: `${topic}:${awaitHash(request.id, sessionId)}`, payload: structuredClone(request.data) },
  }
  const sql: Array<{ text: string; values: readonly unknown[] }> = []
  const clients: Client[] = []
  const pool = { async connect() {
    let updated = false
    const client: Client = {
      query: vi.fn(async (text: string, values: readonly unknown[] = []) => {
        sql.push({ text, values })
        if (text.startsWith("BEGIN")) return { command: "BEGIN", rows: [], rowCount: 0 }
        if (text === "SELECT set_config($1, $2, true) AS owner") return { command: "SELECT", rows: [{ owner: values[1] }], rowCount: 1 }
        if (text === "COMMIT") {
          if (updated && state.failCommitOnce) { state.failCommitOnce = false; throw new Error("database acknowledgement lost") }
          return { command: "COMMIT", rows: [], rowCount: 0 }
        }
        if (text === "ROLLBACK") return { command: "ROLLBACK", rows: [], rowCount: 0 }
        if (text.includes('FROM "agent_outbox"') && text.includes("FOR UPDATE")) {
          return { command: "SELECT", rows: [{ ...state.row, published: state.published }], rowCount: 1 }
        }
        if (text.startsWith('UPDATE "agent_outbox"')) {
          updated = true
          const matches = values[0] === state.row.id && values[1] === topic && values[2] === sessionId
            && values[3] === state.row.idempotencyKey && JSON.stringify(state.row.payload) === values[4]
          if (matches && !state.published) { state.published = true; return { command: "UPDATE", rows: [{ id: state.row.id }], rowCount: 1 } }
          return { command: "UPDATE", rows: [], rowCount: 0 }
        }
        if (text.includes('FROM "agent_outbox"')) {
          const matches = values[0] === state.row.id && values[1] === topic && values[2] === sessionId
            && values[3] === state.row.idempotencyKey
          return { command: "SELECT", rows: matches ? [{ ...state.row, published: state.published }] : [], rowCount: matches ? 1 : 0 }
        }
        throw new Error(`unexpected relay SQL: ${text}`)
      }),
      release: vi.fn(),
    }
    clients.push(client)
    return client
  } }
  const jobs = new Map<string, Job<RootTaskHistoryEligibleOwnerBuildJobData>>()
  const queue = {
    name,
    getJob: vi.fn(async (id: string) => jobs.get(id)),
    add: vi.fn(async (name: string, data: RootTaskHistoryEligibleOwnerBuildJobData, options: { jobId: string }) => {
      const current = jobs.get(options.jobId) ?? exactJob(data, { name }, request)
      jobs.set(options.jobId, current)
      return current
    }),
  }
  readIntent.mockImplementation(async (_client: unknown, scope: { userId: string }, jobId: string) => {
    if (scope.userId !== user.userId || jobId !== request.id) return { status: "unavailable" }
    return { status: "exact", sessionId, publication: state.published ? "published" : "pending", binding: request }
  })
  authorize.mockResolvedValue(true)
  verifyLocked.mockResolvedValue(true)
  return { pool, queue, state, jobs, sql, clients }
}

function awaitHash(jobId: string, anchor: string): string {
  return createHash("sha256").update(JSON.stringify([jobId, anchor])).digest("hex")
}

beforeEach(() => {
  readIntent.mockReset()
  authorize.mockReset()
  verifyLocked.mockReset()
})

describe("nominated owner build intent relay", () => {
  it("publishes the exact deterministic job, reads it back, then acknowledges the exact row", async () => {
    const f = fixture()
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).resolves.toEqual({ status: "published", jobId: binding.id })
    expect(f.queue.add).toHaveBeenCalledExactlyOnceWith(binding.name, binding.data, { jobId: binding.id, ...ADD_OPTIONS })
    expect(f.queue.getJob.mock.calls.map(([id]) => id)).toEqual([binding.id, binding.id])
    expect(f.state.published).toBe(true)
    expect(f.sql.filter(call => call.text.includes('"agent_outbox"')).every(call => call.values.includes(topic))).toBe(true)
    expect(f.clients.every(client => client.release.mock.calls[0]?.[0] !== true)).toBe(true)
  })

  it("reuses the exact deterministic job after queue add succeeds but its acknowledgement is lost", async () => {
    const f = fixture()
    f.queue.add.mockImplementationOnce(async (name, data, options) => {
      const job = exactJob(data, { name })
      f.jobs.set(options.jobId, job)
      throw new Error("queue acknowledgement lost")
    })
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).rejects.toThrow("queue acknowledgement lost")
    expect(f.state.published).toBe(false)
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).resolves.toMatchObject({ status: "published" })
    expect(f.queue.add).toHaveBeenCalledOnce()
    expect(f.jobs.size).toBe(1)
  })

  it("does not contact Redis for an exact already-published replay", async () => {
    const f = fixture()
    f.state.published = true
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).resolves.toEqual({ status: "already_published", jobId: binding.id })
    expect(f.queue.getJob).not.toHaveBeenCalled()
    expect(f.queue.add).not.toHaveBeenCalled()
    expect(f.sql.some(call => call.text.includes("FOR UPDATE"))).toBe(false)
  })

  it("reuses an exact existing job without rewriting its prior retry or retention options", async () => {
    const f = fixture()
    f.jobs.set(binding.id, exactJob(binding.data, { opts: { attempts: 1, removeOnComplete: 100, removeOnFail: 200 } }))
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).resolves.toEqual({ status: "published", jobId: binding.id })
    expect(f.queue.getJob).toHaveBeenCalledOnce()
    expect(f.queue.add).not.toHaveBeenCalled()
    expect(f.state.published).toBe(true)
  })

  it.each([
    ["ID", { id: "other" }],
    ["name", { name: "other" }],
    ["queue", { queueName: "other" }],
    ["payload", { data: { ...binding.data, expectedConsentVersion: 5 } }],
  ])("rejects an existing BullMQ job with mismatched %s", async (_label, changes) => {
    const f = fixture()
    f.jobs.set(binding.id, exactJob(binding.data, changes))
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).rejects.toThrow("owner_build_relay_queue_identity_mismatch")
    expect(f.queue.add).not.toHaveBeenCalled()
    expect(f.state.published).toBe(false)
  })

  it("leaves the intent pending when the new-job readback does not match", async () => {
    const f = fixture()
    f.queue.add.mockImplementationOnce(async (name, data, options) => {
      const wrong = exactJob(data, { name, queueName: "unexpected" })
      f.jobs.set(options.jobId, wrong)
      return wrong
    })
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).rejects.toThrow("owner_build_relay_queue_readback_mismatch")
    expect(f.state.published).toBe(false)
  })

  it("refuses a mismatched job ID returned by Queue.add", async () => {
    const f = fixture()
    f.queue.add.mockImplementationOnce(async (name, data) => exactJob(data, { id: "other", name }))
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).rejects.toThrow("owner_build_relay_queue_add_unconfirmed")
    expect(f.queue.getJob).toHaveBeenCalledOnce()
    expect(f.state.published).toBe(false)
  })

  it("refuses stale owner or exited-session authority before queue access", async () => {
    const f = fixture()
    authorize.mockResolvedValueOnce(false)
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).resolves.toEqual({ status: "unavailable" })
    expect(verifyLocked).not.toHaveBeenCalled()
    expect(f.queue.getJob).not.toHaveBeenCalled()
    expect(f.queue.add).not.toHaveBeenCalled()
    expect(f.state.published).toBe(false)
  })

  it("refuses a crossed tenant before queue access", async () => {
    const f = fixture()
    await expect(publish(f.pool as never, f.queue as never, { userId: "owner-b" }, binding.id))
      .resolves.toEqual({ status: "unavailable" })
    expect(authorize).not.toHaveBeenCalled()
    expect(f.queue.getJob).not.toHaveBeenCalled()
    expect(f.queue.add).not.toHaveBeenCalled()
  })

  it("rechecks the original outbox Session and payload under the row lock", async () => {
    const f = fixture()
    verifyLocked.mockImplementationOnce(async () => {
      f.state.row = { ...f.state.row, aggregateId: "foreign-session" }
      return true
    })
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).resolves.toEqual({ status: "unavailable" })
    expect(f.queue.getJob).not.toHaveBeenCalled()
    expect(f.queue.add).not.toHaveBeenCalled()
  })

  it("survives a lost database commit acknowledgement without publishing a second job", async () => {
    const f = fixture()
    f.state.failCommitOnce = true
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).rejects.toThrow("database acknowledgement lost")
    expect(f.state.published).toBe(true)
    await expect(publish(f.pool as never, f.queue as never, user, binding.id)).resolves.toEqual({ status: "already_published", jobId: binding.id })
    expect(f.queue.add).toHaveBeenCalledOnce()
    expect(f.queue.getJob).toHaveBeenCalledTimes(2)
  })

  it("serializes concurrent acknowledgements around one stable queue identity", async () => {
    const f = fixture()
    let releaseLookups!: () => void
    const lookupsReady = new Promise<void>(resolve => { releaseLookups = resolve })
    let initialLookups = 0
    f.queue.getJob.mockImplementation(async id => {
      initialLookups++
      if (initialLookups <= 2) {
        if (initialLookups === 2) releaseLookups()
        await lookupsReady
        return undefined
      }
      return f.jobs.get(id)
    })
    const [left, right] = await Promise.all([
      publish(f.pool as never, f.queue as never, user, binding.id),
      publish(f.pool as never, f.queue as never, user, binding.id),
    ])
    expect([left.status, right.status].sort()).toEqual(["already_published", "published"])
    expect(new Set(f.queue.add.mock.calls.map(([, , options]) => options.jobId))).toEqual(new Set([binding.id]))
    expect(f.jobs.size).toBe(1)
    expect(f.state.published).toBe(true)
  })
})

function nativeV3Binding() {
  const turn = "source-turn", event = "source-start-event"
  const restored = restoreRootTaskHistoryEligibleOwnerBuildJobBinding({
    ...intent, userId: user.userId, schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3,
    semanticsVersion: EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, sourceSessionId: sessionId,
    sourceTurnId: turn, sourceRootTaskId: "source-root", nativeStartEventId: event,
    nativeStartEventIdempotencyKey: "turn:" + turn + ":event:turn-started", nativeStartOutboxId: "agent-outbox-" + event,
    nativeStartOutboxTopic: "agent.events", nativeStartOutboxIdempotencyKey: "agent-event:" + event,
    startWitnessEventId: "source-witness", startWitnessXid8: "18446744073709551615",
  })
  if (!restored || restored.queueName !== ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME) {
    throw new Error("Expected the real v3 binding in the v3 queue")
  }
  return restored
}

describe("explicit native v3 owner build relay", () => {
  it.each([
    { payload: "v3", queue: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME, mode: explicitMode },
    { payload: "v3", queue: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME, mode: undefined },
    { payload: "v1", queue: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME, mode: explicitMode },
    { payload: "v1", queue: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME, mode: undefined },
    { payload: "v3", queue: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME, mode: "unknown" as never },
  ] as const)("rejects cross-mode intent and Queue combinations %#", async ({ payload, queue, mode }) => {
    const selected = payload === "v3" ? nativeV3Binding() : binding
    const f = fixture(selected, queue)
    await expect(publish(f.pool as never, f.queue as never, user, selected.id, mode)).resolves.toEqual({ status: "unavailable" })
    expect(authorize).not.toHaveBeenCalled()
    expect(f.queue.getJob).not.toHaveBeenCalled()
    expect(f.queue.add).not.toHaveBeenCalled()
    expect(f.sql.some(call => call.text.startsWith("UPDATE"))).toBe(false)
  })

  it("refuses unnamed v3 queues and unknown persisted versions before writes", async () => {
    const selected = nativeV3Binding()
    const f = fixture(selected)
    const { getJob, add } = f.queue
    await expect(publish(f.pool as never, { getJob, add } as never, user, selected.id, explicitMode))
      .resolves.toEqual({ status: "unavailable" })
    readIntent.mockResolvedValueOnce({ status: "exact", sessionId, publication: "pending",
      binding: { ...selected, data: { ...selected.data, schemaVersion: "unknown" } } })
    await expect(publish(f.pool as never, f.queue as never, user, selected.id, explicitMode))
      .resolves.toEqual({ status: "unavailable" })
    expect(getJob).not.toHaveBeenCalled()
    expect(add).not.toHaveBeenCalled()
    expect(f.state.published).toBe(false)
  })

  it("publishes and acknowledges with exact v3 consent, Session and native anchor checks on both passes", async () => {
    const selected = nativeV3Binding()
    const f = fixture(selected)
    await expect(publish(f.pool as never, f.queue as never, user, selected.id, explicitMode))
      .resolves.toEqual({ status: "published", jobId: selected.id })
    expect(authorize).toHaveBeenNthCalledWith(1, f.clients[0], user, { sessionId, binding: selected })
    expect(authorize).toHaveBeenNthCalledWith(2, f.clients[1], user, { sessionId, binding: selected })
    expect(verifyLocked).toHaveBeenCalledTimes(2)
    expect(f.queue.getJob.mock.calls.map(([id]) => id)).toEqual([selected.id, selected.id])
    expect(f.queue.add).toHaveBeenCalledExactlyOnceWith(selected.name, selected.data, { jobId: selected.id, ...ADD_OPTIONS })
    expect(f.jobs.get(selected.id)?.queueName).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME)
    expect(f.state.published).toBe(true)
  })

  it.each(["consent", "anchor", "outbox"] as const)("keeps the v3 row pending if %s changed after enqueue", async changed => {
    const selected = nativeV3Binding()
    const f = fixture(selected)
    if (changed === "consent") authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    if (changed === "anchor") verifyLocked.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    if (changed === "outbox") verifyLocked.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      f.state.row = { ...f.state.row, aggregateId: "another-session" }
      return true
    })
    await expect(publish(f.pool as never, f.queue as never, user, selected.id, explicitMode))
      .resolves.toEqual({ status: "unavailable" })
    expect(f.queue.add).toHaveBeenCalledOnce()
    expect(f.sql.some(call => call.text.startsWith("UPDATE"))).toBe(false)
    expect(f.state.published).toBe(false)
  })

  it("rejects a job read back from another queue even with the exact v3 ID and payload", async () => {
    const selected = nativeV3Binding()
    const f = fixture(selected)
    f.jobs.set(selected.id, exactJob(selected.data, { queueName: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME }, selected))
    await expect(publish(f.pool as never, f.queue as never, user, selected.id, explicitMode))
      .rejects.toThrow("owner_build_relay_queue_identity_mismatch")
    expect(f.queue.add).not.toHaveBeenCalled()
    expect(f.state.published).toBe(false)
  })

  it("recovers a lost v3 enqueue acknowledgement with the same retained job", async () => {
    const selected = nativeV3Binding()
    const f = fixture(selected)
    f.queue.add.mockImplementationOnce(async (name, data, options) => {
      f.jobs.set(options.jobId, exactJob(data, { name }, selected))
      throw new Error("queue acknowledgement lost")
    })
    const publishV3 = () => publish(f.pool as never, f.queue as never, user, selected.id, explicitMode)
    await expect(publishV3()).rejects.toThrow("queue acknowledgement lost")
    expect(f.state.published).toBe(false)
    await expect(publishV3()).resolves.toEqual({ status: "published", jobId: selected.id })
    await expect(publishV3()).resolves.toEqual({ status: "already_published", jobId: selected.id })
    expect(f.queue.add).toHaveBeenCalledOnce()
    expect([...f.jobs.keys()]).toEqual([selected.id])
  })
})
