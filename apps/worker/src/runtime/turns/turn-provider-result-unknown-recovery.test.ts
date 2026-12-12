import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type { TurnLease } from "./lease.js"
import type { TurnEnginePool } from "./turn-engine-owner-sql.js"
import { recoverProviderResultUnknown } from "./turn-provider-result-unknown-recovery.js"

const mocks = vi.hoisted(() => ({
  chronology: vi.fn(), lockTurn: vi.fn(), admission: vi.fn(), agenda: vi.fn(), evidence: vi.fn(), digest: vi.fn(), terminal: vi.fn(),
}))
vi.mock("../context/root-task-history-chronology-witness.js", () => ({ acquireRootTaskHistoryChronologyLock: mocks.chronology }))
vi.mock("../session-gate.js", () => ({ assertSessionWorkAdmission: mocks.admission }))
vi.mock("./turn-engine-owner-sql.js", () => ({ lockTurnEngineOwnedTurn: mocks.lockTurn }))
vi.mock("./turn-committed-agenda-resume.js", () => ({ readStoredInputBoundStepAgenda: mocks.agenda }))
vi.mock("./turn-pre-agenda-model-failure.js", () => ({ readPreAgendaModelFailureEvidence: mocks.evidence }))
vi.mock("./turn-agenda-context-binding.js", () => ({ readAgendaContextBindingDigest: mocks.digest }))
vi.mock("./turn-provider-result-unknown-terminal.js", () => ({ commitProviderResultUnknownWithClient: mocks.terminal }))
vi.mock("./turn-engine-event-batch.js", () => ({ appendTurnEngineEventBatch: vi.fn() }))

const now = new Date("2026-10-20T12:00:10.000Z")
const lease: TurnLease = { turnId: "turn-1", sessionId: "session-1", userId: "user-1", ownerId: "owner-1", leaseVersion: 4,
  leaseStartedAt: new Date("2026-10-20T11:59:10.000Z"), leaseExpiresAt: new Date("2026-10-20T12:01:10.000Z") }
const rootTaskId = "root-1"
const ordinaryInput = { goal: "Find roles", content: [{ type: "text", text: "Find roles" }], clientMessageId: "message-1",
  intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
const discoveryInput = { goal: "Find roles", content: [{ type: "text", text: "Find roles" }], clientMessageId: "message-2",
  intent: { kind: "interactive_discovery_shortlist", version: 1 } }
const contextDigest = "a".repeat(64)
const commit = { status: "provider_result_unknown", errorCode: "provider_result_unknown", receiptEventId: "receipt-1",
  contextDigest, events: [] }
type CommitResult = Readonly<{ command: "COMMIT"; rows: readonly unknown[]; rowCount: number }>

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function fixture(input: { session?: boolean; turn?: Record<string, unknown>; steps?: readonly Record<string, unknown>[];
  commitError?: Error; commitResult?: Promise<CommitResult> } = {}) {
  const calls: string[] = []
  const client = { query: vi.fn(async (sql: string) => {
    calls.push(sql)
    if (sql === "COMMIT" && input.commitError) throw input.commitError
    if (sql === "COMMIT" && input.commitResult) return input.commitResult
    if (sql === "COMMIT") return { command: "COMMIT", rows: [], rowCount: 0 }
    if (sql === "ROLLBACK") return { command: "ROLLBACK", rows: [], rowCount: 0 }
    if (sql.startsWith('SELECT "id" FROM "agent_sessions"')) return { rows: input.session === false ? [] : [{ id: lease.sessionId }] }
    if (sql.includes('FROM "agent_turns"')) return { rows: [input.turn ?? { rootTaskId, source: "user", executionMode: "canonical_task_graph", input: ordinaryInput }] }
    if (sql.includes('FROM "agent_steps"')) return { rows: input.steps ?? [{ id: "step-1", taskId: rootTaskId, ordinal: 1, attempt: 1,
      status: "streaming", inputThroughSequence: "3", consumedInputIds: [], modelProfileSnapshot: { provider: "provider", model: "model" } }] }
    return { rows: [], rowCount: 1 }
  }), release: vi.fn() }
  return { calls, client, pool: { connect: vi.fn(async () => client) } as unknown as TurnEnginePool }
}

beforeEach(() => {
  mocks.chronology.mockReset().mockResolvedValue({ userId: lease.userId, xid8: "77" })
  mocks.lockTurn.mockReset().mockResolvedValue(true)
  mocks.admission.mockReset().mockResolvedValue(undefined)
  mocks.agenda.mockReset().mockResolvedValue({ eventId: "agenda-1", sequence: 4n })
  mocks.evidence.mockReset().mockResolvedValue({ kind: "started_unresolved", startEventId: "model-start-1", failureEventId: null })
  mocks.digest.mockReset().mockResolvedValue(contextDigest)
  mocks.terminal.mockReset().mockResolvedValue(commit)
})

describe("provider result unknown startup recovery", () => {
  it("terminalizes the exact leased ordinary Objective before canonical replay", async () => {
    const fake = fixture()
    await expect(recoverProviderResultUnknown(fake.pool, lease, now)).resolves.toEqual(commit)
    expect(mocks.terminal).toHaveBeenCalledOnce()
    expect(mocks.terminal.mock.calls[0]?.[0]).toBe(fake.client)
    expect(mocks.terminal.mock.calls[0]?.[1]).toMatchObject({ kind: "turn", userId: lease.userId, sessionId: lease.sessionId,
      turnId: lease.turnId, rootTaskId, ownerId: lease.ownerId, leaseVersion: lease.leaseVersion })
    expect(mocks.terminal.mock.calls[0]?.slice(2, 6)).toEqual(["step-1", "agenda-1", null, now])
    expect(fake.calls.at(-1)).toBe("COMMIT")
    expect(fake.client.release).toHaveBeenCalledWith(undefined)
  })

  it("terminalizes the exact leased interactive-discovery Turn before canonical replay", async () => {
    const fake = fixture({ turn: { rootTaskId, source: "user", executionMode: "canonical_task_graph", input: discoveryInput } })
    await expect(recoverProviderResultUnknown(fake.pool, lease, now)).resolves.toEqual(commit)
    expect(mocks.terminal).toHaveBeenCalledOnce()
    expect(mocks.terminal.mock.calls[0]?.[0]).toBe(fake.client)
    expect(mocks.terminal.mock.calls[0]?.[1]).toMatchObject({ kind: "turn", userId: lease.userId, sessionId: lease.sessionId,
      turnId: lease.turnId, rootTaskId, ownerId: lease.ownerId, leaseVersion: lease.leaseVersion })
    expect(mocks.terminal.mock.calls[0]?.slice(2, 6)).toEqual(["step-1", "agenda-1", null, now])
  })

  it.each([
    ["foreign input shape", { ...ordinaryInput, unknown: true }],
    ["missing objective intent", { ...ordinaryInput, intent: { kind: "other" } }],
    ["extra discovery selector", { ...discoveryInput, selectedJobPreparation: { jobId: "foreign-job" } }],
    ["unknown discovery version", { ...discoveryInput, intent: { kind: "interactive_discovery_shortlist", version: 2 } }],
  ])("does not recover %s", async (_label, input) => {
    const fake = fixture({ turn: { rootTaskId, source: "user", executionMode: "canonical_task_graph", input } })
    await expect(recoverProviderResultUnknown(fake.pool, lease, now)).resolves.toBeNull()
    expect(mocks.terminal).not.toHaveBeenCalled()
    expect(fake.calls.at(-1)).toBe("COMMIT")
  })

  it("does not terminalize without exact started-event evidence", async () => {
    mocks.evidence.mockResolvedValueOnce(null)
    const fake = fixture()
    await expect(recoverProviderResultUnknown(fake.pool, lease, now)).resolves.toBeNull()
    expect(mocks.terminal).not.toHaveBeenCalled()
  })

  it("holds the checked-out client until a no-match COMMIT settles", async () => {
    const pendingCommit = deferred<CommitResult>()
    const fake = fixture({ session: false, commitResult: pendingCommit.promise })
    const recovery = recoverProviderResultUnknown(fake.pool, lease, now)
    await vi.waitFor(() => expect(fake.calls.at(-1)).toBe("COMMIT"))
    expect(fake.client.release).not.toHaveBeenCalled()

    pendingCommit.resolve({ command: "COMMIT", rows: [], rowCount: 0 })
    await expect(recovery).resolves.toBeNull()
    expect(fake.client.release).toHaveBeenCalledOnce()
    expect(fake.client.release).toHaveBeenCalledWith(undefined)
    expect(mocks.terminal).not.toHaveBeenCalled()
  })

  it("discards a checked-out client when a no-match COMMIT is rejected", async () => {
    const pendingCommit = deferred<CommitResult>()
    const fake = fixture({ session: false, commitResult: pendingCommit.promise })
    const recovery = recoverProviderResultUnknown(fake.pool, lease, now)
    await vi.waitFor(() => expect(fake.calls.at(-1)).toBe("COMMIT"))
    expect(fake.client.release).not.toHaveBeenCalled()

    pendingCommit.reject(new Error("connection lost"))
    await expect(recovery).rejects.toThrow("connection lost")
    expect(fake.calls.slice(-2)).toEqual(["COMMIT", "ROLLBACK"])
    expect(fake.client.release).toHaveBeenCalledOnce()
    expect(fake.client.release).toHaveBeenCalledWith(expect.any(Error))
    expect(mocks.terminal).not.toHaveBeenCalled()
  })

  it("discards a connection whose terminal commit acknowledgement is unknown", async () => {
    const fake = fixture({ commitError: new Error("connection lost") })
    await expect(recoverProviderResultUnknown(fake.pool, lease, now)).rejects.toThrow("connection lost")
    expect(fake.calls.at(-1)).toBe("ROLLBACK")
    expect(fake.client.release).toHaveBeenCalledWith(expect.any(Error))
  })
})
