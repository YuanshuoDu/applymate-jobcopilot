import { createHash } from "node:crypto"
import type { Pool } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { consumeSettledApprovedFillResume } from "./settled-approved-fill-resume-consumer.js"
import { parkedSettledFillProof } from "../runtime/turns/approved-fill-settled-terminal-proof.js"
import type { AtomicTurnCompletionInput } from "../runtime/turns/turn-engine-types.js"

const mocks = vi.hoisted(() => ({ lock: vi.fn(), claim: vi.fn(), proof: vi.fn(), writer: vi.fn(), witness: vi.fn() }))
vi.mock("./settled-approved-fill-resume-claim.js", () => ({ lockSettledFillResumeScope: mocks.lock, claimParkedSettledFillResume: mocks.claim }))
vi.mock("../runtime/turns/approved-fill-settled-terminal-proof.js", () => ({
  parkedSettledFillProof: Symbol("parked"), readApprovedFillSettledTerminalProof: mocks.proof,
}))
vi.mock("../runtime/turns/turn-engine-terminal-commit.js", () => ({ commitSettledApprovedFillTerminalInTransaction: mocks.writer }))
vi.mock("../runtime/context/root-task-history-chronology-witness.js", async original => ({
  ...await original<typeof import("../runtime/context/root-task-history-chronology-witness.js")>(),
  readRootTaskHistoryChronologyWitness: mocks.witness,
}))

const userId = "owner", sessionId = "session", turnId = "fill", rootTaskId = "root"
const applicationTaskId = "application", approvalId = "application-fill:application:fill"
const digest = (fields: string[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex")
const handoff = {
  id: "settled-fill-resume-outbox-" + digest([applicationTaskId, turnId]), aggregateId: sessionId,
  topic: "agent.reviewed-fill.settled-resume", idempotencyKey: "settled-fill-resume:" + digest([applicationTaskId, turnId]),
  payload: {
    schemaVersion: "agent-harness.v2.settled-approved-fill-resume.v1", userId, sessionId, fillTurnId: turnId, rootTaskId,
    applicationTaskId, jobId: "job", approvalId, constraintHash: "a".repeat(64), submissionAttemptId: "attempt",
    workerTaskId: "apply-submit-" + digest([applicationTaskId, turnId, approvalId]), executionId: "execution",
    startedEventId: "evt_execution", settledEventId: "settled", terminalEventId: "observed",
  },
}
const now = new Date("2026-12-01T10:00:00Z")
const lease = { userId, sessionId, turnId, ownerId: "private-owner", leaseVersion: 5, leaseStartedAt: now, leaseExpiresAt: new Date(now.getTime() + 30_000) }
const { schemaVersion: _schema, constraintHash, ...identity } = handoff.payload
const proof = {
  ...identity, approvalScopeHash: constraintHash, fillerTaskId: "filler", fillerAttemptCount: 1,
  sourceTurnId: "source", sourceGraphRevision: 3, sourceRootTaskId: "source-root", writerTaskId: "writer", reviewerTaskId: "reviewer",
  reviewerToolCallId: "review-call", reviewHash: `sha256:${"f".repeat(64)}`, reviewedArtifactId: "reviewed-artifact",
  reviewedArtifactVersion: 2, reviewedContentHash: `sha256:${"f".repeat(64)}`, sourceDigest: `sha256:${"f".repeat(64)}`,
  artifactHash: "1".repeat(64), approvalRevision: 3, approvalConsumedAt: now.toISOString(), materialHash: "2".repeat(64),
  answersHash: "3".repeat(64), outboxId: "native-outbox", outboxPublishedAt: now.toISOString(), queuedEventId: "queued",
  terminalState: "completed", attemptsMade: 1, attempts: 3,
}
const accounting = { nextOrdinal: 3, inputThroughSequence: 4n, stepCount: 2, toolCallCount: 1, usage: { inputTokens: 7, outputTokens: 2, estimatedCostUsd: 0.003 } }
type Terminal = AtomicTurnCompletionInput & { response: string; now: Date }

function fixture(options: { ackFails?: boolean; firstCommit?: "lost-ack" | "missing-tag" | "rollback"; stored?: unknown } = {}) {
  const calls: string[] = []
  let state = { provisional: false, ack: false, terminal: null as Terminal | null }
  let snapshot = { ...state }
  let firstCommit = options.firstCommit
  const client = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.startsWith("BEGIN")) { calls.push("begin"); snapshot = { ...state }; return { rows: [] } }
      if (sql === "ROLLBACK") { calls.push("rollback"); state = snapshot; return { command: "ROLLBACK", rows: [] } }
      if (sql === "COMMIT") {
        calls.push("commit")
        const outcome = firstCommit
        firstCommit = undefined
        if (outcome === "rollback") { state = snapshot; return { command: "ROLLBACK", rows: [] } }
        snapshot = { ...state }
        if (outcome === "lost-ack") throw new Error("commit acknowledgement lost")
        return { command: outcome === "missing-tag" ? undefined : "COMMIT", rows: [] }
      }
      if (sql.includes("set_config")) { calls.push("tenant"); return { rows: [] } }
      if (sql.includes(" AS transaction_id")) {
        if (sql.includes("pg_advisory_xact_lock")) calls.push("source")
        return { rows: [{ transaction_id: "583" }] }
      }
      if (sql.includes("pg_advisory_xact_lock")) { calls.push("chronology"); return { rows: [] } }
      if (sql.includes('AS "xid8"')) return { rows: [{ xid8: "583" }] }
      if (sql.includes('FROM "agent_outbox"')) {
        calls.push("receipt")
        return { rows: [{ ...(options.stored ?? handoff) as object, publishedAt: state.ack ? now : null,
          attemptCount: state.ack ? 1 : 0, lastError: null }] }
      }
      if (sql.startsWith('UPDATE "agent_outbox"')) {
        calls.push("ack")
        expect(state.terminal).not.toBeNull()
        expect(values?.slice(0, 4)).toEqual([handoff.id, handoff.idempotencyKey, handoff.topic, handoff.aggregateId])
        expect(JSON.parse(String(values?.[4]))).toEqual(handoff.payload)
        if (options.ackFails) return { rows: [], rowCount: 0 }
        state.ack = true
        return { rows: [{ id: handoff.id }], rowCount: 1 }
      }
      if (sql.includes('step."id" AS "stepId"') && state.terminal) {
        const { stepId, finalItemId, response } = state.terminal
        return { rows: [{ stepId, finalItemId, ordinal: accounting.nextOrdinal, finalResponse: response, final: JSON.parse(response) }] }
      }
      throw new Error("Unexpected consumer query")
    }),
    release: vi.fn(),
  }
  const replayClient = { ...client, release: vi.fn() }
  const connect = vi.fn(async () => replayClient).mockResolvedValueOnce(client)
  mocks.lock.mockImplementation(async () => {
    calls.push("scope")
    return state.terminal ? { status: "completed", leaseVersion: 5, rootResult: { status: "completed",
      finalItemId: state.terminal.finalItemId, waitId: null, stepCount: 3, toolCallCount: 1 } }
      : { status: "parked", leaseVersion: 4, revision: 5, rootResult: null }
  })
  mocks.claim.mockImplementation(async () => { calls.push("claim"); state.provisional = true; return { accounting, lease } })
  mocks.proof.mockImplementation(async () => { calls.push("proof"); return proof })
  mocks.writer.mockImplementation(async (transaction: unknown, input: Terminal) => {
    calls.push("writer")
    expect(transaction).toMatchObject({ client: await connect.mock.results.at(-1)?.value, chronologyLock: { userId, xid8: "583" } })
    state.provisional = false
    state.terminal = input
    return { status: "completed", finalItemId: input.finalItemId, events: [] }
  })
  mocks.witness.mockResolvedValue({ eventId: "terminal-witness" })
  const pool = { connect } as unknown as Pool
  return { calls, client, replayClient, connect, state: () => state,
    consume: (receipt: unknown = handoff, observer?: (stage: string, disposition: string) => void) => consumeSettledApprovedFillResume(pool, receipt, observer) }
}

beforeEach(() => vi.resetAllMocks())

describe("private settled Fill resume consumer", () => {
  it("reports a known commit only after the actual ACK and isolates observer failures", async () => {
    const test = fixture(), stages: string[] = []
    const report = (stage: string, disposition: string) => {
      stages.push(`${stage}:${disposition}`)
      if (stage === "commit") expect(test.calls.at(-1)).toBe("commit")
      throw new Error("private observer failure")
    }
    await expect(test.consume(handoff, report)).resolves.toMatchObject({ kind: "completed" })
    expect(stages).toEqual(["scope:entered", "scope:advanced", "receipt_state:entered", "receipt_state:advanced",
      "terminal_proof:entered", "terminal_proof:advanced", "terminal_write:entered", "terminal_write:advanced",
      "ack:entered", "ack:advanced", "commit:advanced"])
    expect(stages.join(" ")).not.toContain("private")
  })

  it("distinguishes proof refusal, ACK failure, and an unconfirmed commit", async () => {
    const stages: string[] = [], report = (stage: string, disposition: string) => stages.push(`${stage}:${disposition}`)
    const badProof = fixture()
    mocks.proof.mockResolvedValueOnce({ ...proof, executionId: "other" })
    expect(await badProof.consume(handoff, report)).toEqual({ kind: "unavailable" })
    expect(stages).toContain("terminal_proof:unavailable")
    expect(stages).not.toContain("ack:entered")
    stages.length = 0
    const badAck = fixture({ ackFails: true })
    await expect(badAck.consume(handoff, report)).rejects.toThrow("settled_fill_resume_ack_unconfirmed")
    expect(stages).toContain("ack:exception")
    expect(stages).not.toContain("commit:advanced")
    stages.length = 0
    const lostCommit = fixture({ firstCommit: "lost-ack" })
    await expect(lostCommit.consume(handoff, report)).rejects.toThrow("commit acknowledgement lost")
    expect(stages).toContain("ack:advanced")
    expect(stages).toContain("commit:exception")
    expect(stages).not.toContain("commit:advanced")
  })

  it("reports an exception before scoped reads without exposing it", async () => {
    const test = fixture(), stages: string[] = []
    test.client.query.mockRejectedValueOnce(new Error("private database failure"))
    await expect(test.consume(handoff, (stage, disposition) => stages.push(`${stage}:${disposition}`)))
      .rejects.toThrow("private database failure")
    expect(stages).toEqual(["scope:entered", "scope:exception"])
    expect(stages.join(" ")).not.toContain("private")
  })

  it("reports an exact committed replay without claiming or writing a second time", async () => {
    const test = fixture(), stages: string[] = []
    const report = (stage: string, disposition: string) => stages.push(`${stage}:${disposition}`)
    const first = await test.consume(handoff, report)
    expect(first.kind).toBe("completed")
    stages.length = 0
    expect((await test.consume(handoff, report)).kind).toBe("already_completed")
    expect(stages).toContain("receipt_state:replay")
    expect(stages).toContain("commit:replay")
    expect(stages).not.toContain("terminal_write:entered")
    expect(stages).not.toContain("ack:entered")
    expect(mocks.claim).toHaveBeenCalledOnce()
    expect(mocks.writer).toHaveBeenCalledOnce()
  })
  it("uses the fenced client for the claim, exact proof, terminal writer and ACK in order", async () => {
    const test = fixture(), result = await test.consume()
    expect(result.kind).toBe("completed")
    expect(test.calls).toEqual(["begin","tenant","source","chronology","scope","receipt","claim","proof","writer","ack","commit"])
    expect(mocks.proof).toHaveBeenCalledWith(test.client, expect.objectContaining({ lease, rootTaskId, applicationTaskId, approvalId }), parkedSettledFillProof)
    expect(test.state().terminal).toMatchObject({ stepCount: accounting.stepCount + 1, toolCallCount: accounting.toolCallCount, usage: accounting.usage,
      owner: { kind: "turn", rootTaskId, turnId, leaseVersion: lease.leaseVersion } })
    expect(test.state().terminal?.stepId).toMatch(/:3$/)
    expect(test.state()).toMatchObject({ ack: true, provisional: false })
    expect(test.client.release.mock.calls).toEqual([[]])
  })

  it.each([
    ["lost-ack", "commit acknowledgement lost"], ["missing-tag", "turn_terminal_commit_unconfirmed"],
  ] as const)("replays only the exact committed prior result after %s", async (firstCommit, failure) => {
    const test = fixture({ firstCommit })
    await expect(test.consume()).rejects.toThrow(failure)
    expect(test.client.release.mock.calls).toEqual([[true]])
    expect(test.calls.at(-1)).toBe("commit")
    const finalItemId = test.state().terminal?.finalItemId
    expect(finalItemId).toEqual(expect.any(String))
    await expect(test.consume({ ...handoff, payload: { ...handoff.payload, terminalEventId: "another-observation" } }))
      .resolves.toEqual({ kind: "unavailable" })
    await expect(test.consume()).resolves.toEqual({ kind: "already_completed", finalItemId })
    expect(mocks.claim).toHaveBeenCalledOnce()
    expect(mocks.writer).toHaveBeenCalledOnce()
    expect(test.calls.filter(call => call === "ack")).toHaveLength(1)
    expect(mocks.witness).toHaveBeenCalledExactlyOnceWith(test.replayClient, { userId, sessionId, turnId, rootTaskId, boundary: "root_terminal",
      boundaryEventId: "turn:fill:event:turn-completed" })
  })

  it("retries the exact pending handoff after a confirmed server rollback", async () => {
    const test = fixture({ firstCommit: "rollback" })
    await expect(test.consume()).rejects.toThrow("turn_terminal_commit_unconfirmed")
    expect(test.state()).toEqual({ ack: false, provisional: false, terminal: null })
    expect(test.client.release.mock.calls).toEqual([[]])
    expect(test.calls.at(-1)).toBe("commit")
    await expect(test.consume()).resolves.toMatchObject({ kind: "completed", finalItemId: expect.any(String) })
    const finalItemId = test.state().terminal?.finalItemId
    expect(test.state()).toMatchObject({ ack: true, provisional: false })
    await expect(test.consume()).resolves.toEqual({ kind: "already_completed", finalItemId })
    expect(mocks.writer).toHaveBeenCalledTimes(2)
  })

  it.each(["writer", "ack"] as const)("rolls back both effects on %s failure", async failure => {
    const test = fixture({ ackFails: failure === "ack" })
    if (failure === "writer") mocks.writer.mockRejectedValueOnce(new Error("terminal Step fenced"))
    await expect(test.consume()).rejects.toThrow(failure === "ack" ? "settled_fill_resume_ack_unconfirmed" : "terminal Step fenced")
    expect(test.calls.at(-1)).toBe("rollback")
    expect(test.state()).toEqual({ ack: false, provisional: false, terminal: null })
  })

  it.each([
    { userId: "another-owner" }, { executionId: "other-run" }, { terminalEventId: "changed-observation" },
    { submissionAttemptId: "new-attempt" }, { approvalScopeHash: "c".repeat(64) },
  ])("rejects a changed durable proof and rolls back the provisional lease", async change => {
    const test = fixture()
    mocks.proof.mockResolvedValueOnce({ ...proof, ...change })
    await expect(test.consume()).resolves.toEqual({ kind: "unavailable" })
    expect(mocks.writer).not.toHaveBeenCalled()
    expect(test.calls.at(-1)).toBe("rollback")
    expect(test.state()).toEqual({ ack: false, provisional: false, terminal: null })
  })

  it("rejects a malformed caller candidate before opening the database or a changed stored receipt before leasing", async () => {
    const test = fixture({ stored: { ...handoff, payload: { ...handoff.payload, terminalEventId: "other" } } })
    await expect(test.consume({ ...handoff, extra: true })).resolves.toEqual({ kind: "unavailable" })
    expect(test.connect).not.toHaveBeenCalled()
    await expect(test.consume()).resolves.toEqual({ kind: "unavailable" })
    expect(mocks.claim).not.toHaveBeenCalled()
  })

  it("does not claim or ACK an ineligible original scope", async () => {
    const test = fixture()
    mocks.lock.mockResolvedValueOnce(null)
    await expect(test.consume()).resolves.toEqual({ kind: "unavailable" })
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(test.calls).not.toContain("receipt")
  })
})
