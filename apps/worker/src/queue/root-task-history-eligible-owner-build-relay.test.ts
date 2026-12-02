import { createHash } from "node:crypto"
import type { Job } from "bullmq"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { RootTaskHistoryEligibleOwnerBuildIntent } from "../runtime/context/root-task-history-eligible-owner-build-step.js"
import {
  bindRootTaskHistoryEligibleOwnerBuildJob,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
  type RootTaskHistoryEligibleOwnerBuildJobData,
} from "./root-task-history-eligible-owner-build-job.js"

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

function exactJob(data: RootTaskHistoryEligibleOwnerBuildJobData = binding.data, changes: Record<string, unknown> = {}) {
  return {
    id: binding.id, name: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME,
    queueName: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME, repeatJobKey: undefined,
    data: structuredClone(data), ...changes,
  } as unknown as Job<RootTaskHistoryEligibleOwnerBuildJobData>
}

function fixture() {
  const state: State = {
    published: false, failCommitOnce: false,
    row: { id: `agent-outbox-${binding.id}`, topic, aggregateId: sessionId,
      idempotencyKey: `${topic}:${awaitHash(binding.id, sessionId)}`, payload: structuredClone(binding.data) },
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
    getJob: vi.fn(async (id: string) => jobs.get(id)),
    add: vi.fn(async (name: string, data: RootTaskHistoryEligibleOwnerBuildJobData, options: { jobId: string }) => {
      const current = jobs.get(options.jobId) ?? exactJob(data, { name })
      jobs.set(options.jobId, current)
      return current
    }),
  }
  readIntent.mockImplementation(async (_client: unknown, scope: { userId: string }, jobId: string) => {
    if (scope.userId !== user.userId || jobId !== binding.id) return { status: "unavailable" }
    return { status: "exact", sessionId, publication: state.published ? "published" : "pending", binding }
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
