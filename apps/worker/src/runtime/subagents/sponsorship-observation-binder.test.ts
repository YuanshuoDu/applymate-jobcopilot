import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CoordinationTaskView } from "../tools/coordination-types.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { jobSourceMaterialDigest } from "../tools/job-source-proof.js"
import { redactJobReadOutput } from "../tools/job-read-output-redaction.js"
import type { CanonicalToolSourceName } from "../tools/tool-result-reference-types.js"
import { SPONSORSHIP_OBSERVATION_PUBLIC_SCHEMA } from "./sponsorship-observation-contract.js"
import { readSponsorshipWaitObservations, readSponsorshipWaitObservationsWithClient } from "./sponsorship-observation-binder.js"
import { redactDurableWaitOutput } from "../tools/durable-wait-output-redaction.js"

const mocks = vi.hoisted(() => ({ load: vi.fn(), getJob: vi.fn(), readSource: vi.fn() }))
vi.mock("./task-graph-pg-verification-receipts.js", () => ({ loadTaskGraphSponsorshipReceipts: mocks.load }))
vi.mock("../tools/read-data-source.js", () => ({ createPostgresReadToolDataSource: () => ({ getJob: mocks.getJob }) }))
vi.mock("./sponsorship-source-proof-reader.js", async () => ({
  ...(await vi.importActual<typeof import("./sponsorship-source-proof-reader.js")>("./sponsorship-source-proof-reader.js")),
  readSponsorshipSourceProofWithClient: mocks.readSource,
}))

const jobId = "c123456789012345678901234"
const secondJobId = "c223456789012345678901234"
const source = "greenhouse"
const url = "https://jobs.example/role/123"
const secondUrl = "https://jobs.example/role/456"
const JOBS_GET_TOOL = "jobs.get" as CanonicalToolSourceName
const job = {
  id: jobId, company: "Example Ltd", description: "Visa sponsorship may be considered for this role in Ireland.",
  keywords: null, location: "Dublin, Ireland", role: "Software Engineer", salary: null, score: null,
  source, status: "active", url,
}
const structuredResult = {
  schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
  candidates: [{ jobId, source, url, evidenceIds: ["source-evidence"] }],
  evidence: [{ id: "source-evidence", kind: "job", ref: jobId, source }], summary: "One saved listing.",
}
const durableTaskResult = { status: "completed", finalText: "scout result", structuredResult }
const task: CoordinationTaskView = {
  id: "subagent-12345678-1234-4234-9234-123456789012", userId: "user-1", sessionId: "session-1", turnId: "turn-1",
  rootTaskId: "root-1", parentTaskId: "root-1", path: "/root-1/scout", depth: 1,
  role: "scout", taskType: "job_discovery", status: "completed", goal: "Find listings", context: {}, result: durableTaskResult,
  attemptCount: 1, maxAttempts: 1, leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, failureReason: null,
}

function receipt(jobValue: unknown = job, inputJobId = jobId, status: "completed" | "failed" = "completed", suffix = "1", archivedBytes?: number) {
  const callId = `call-${suffix}`
  return [
    { id: `call-item-${suffix}`, revision: 2, stepId: `step-${suffix}`, attempt: 1, ordinal: Number(suffix) - 1, type: "tool_call",
      content: { toolCallId: callId, toolName: "jobs.get", toolVersion: "1", status, errorCode: status === "completed" ? null : "read_failed", input: { jobId: inputJobId } } },
    { id: `result-item-${suffix}`, revision: 1, stepId: `step-${suffix}`, attempt: 1, ordinal: Number(suffix) - 1, type: "tool_result",
      content: { toolCallId: callId, output: status === "completed" ? archivedBytes === undefined ? { job: jobValue }
        : { $ref: "tool-result-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sizeBytes: archivedBytes, sha256: "a".repeat(64) } : null,
        errorCode: status === "completed" ? null : "read_failed" } },
  ]
}

function runtime(input: { items?: readonly unknown[]; receiptRows?: readonly unknown[]; events?: readonly unknown[]; current?: unknown; callCount?: number; resultCount?: number; taskMatches?: boolean; taskResult?: unknown; failTaskLookup?: boolean } = {}) {
  const taskResult = input.taskResult ?? durableTaskResult
  let transactionAborted = false
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      void params
      if (sql.startsWith("ROLLBACK TO SAVEPOINT")) { transactionAborted = false; return { rows: [] } }
      if (sql.startsWith("SAVEPOINT") || sql.startsWith("RELEASE SAVEPOINT")) return { rows: [] }
      if (sql === "SELECT 1") {
        if (transactionAborted) throw new Error("transaction remains aborted")
        return { rows: [{ value: 1 }] }
      }
      if (sql.startsWith("BEGIN") || sql.includes("set_config") || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] }
      if (input.failTaskLookup && sql.includes('FROM "sub_agent_tasks"')) {
        transactionAborted = true
        throw new Error("private owned-read SQL detail")
      }
      if (sql.includes('FROM "sub_agent_tasks"')) return { rows: input.taskMatches === false ? [] : [{ result: taskResult, context: task.context }] }
      if (sql.includes("COUNT(*) FILTER")) return { rows: [{ callCount: input.callCount ?? input.items?.filter(item => (item as { type: string }).type === "tool_call").length ?? 1,
        resultCount: input.resultCount ?? input.items?.filter(item => (item as { type: string }).type === "tool_result").length ?? 1 }] }
      if (sql.includes('SELECT item."id"')) return { rows: [...input.receiptRows ?? []] }
      if (sql.includes('SELECT event."id"')) return { rows: [...input.events ?? []] }
      throw new Error("unexpected query")
    }), release: vi.fn(),
  }
  const pool = { connect: vi.fn(async () => client) }
  mocks.load.mockResolvedValue({ items: input.items ?? receipt(), outcomes: new Map([["call-1", "completed"]]), replayReceipts: [], evidenceObservations: [] })
  mocks.getJob.mockResolvedValue(input.current === undefined ? job : input.current)
  mocks.readSource.mockResolvedValue({ job, materialDigest: jobSourceMaterialDigest(job) })
  return { pool, client }
}

function twoCandidateResult() {
  const secondCandidate = { jobId: secondJobId, source, url: secondUrl, evidenceIds: ["second-source-evidence"] }
  return { ...durableTaskResult, structuredResult: {
    ...structuredResult, candidates: [...structuredResult.candidates, secondCandidate],
    evidence: [...structuredResult.evidence, { id: "second-source-evidence", kind: "job", ref: secondJobId, source }],
    summary: "Two saved listings.",
  } }
}

describe("same-Job sponsorship observation receipt binder", () => {
  beforeEach(() => { mocks.load.mockReset(); mocks.getJob.mockReset(); mocks.readSource.mockReset() })

  it("keeps no jobs.get as not_checked rather than a negative claim", async () => {
    const f = runtime({ callCount: 0, resultCount: 0 })
    const [value] = await readSponsorshipWaitObservations(f.pool as never, task) ?? []
    expect(value?.observation).toMatchObject({ schemaVersion: SPONSORSHIP_OBSERVATION_PUBLIC_SCHEMA, status: "not_checked", reason: "not_performed" })
    expect(mocks.load).not.toHaveBeenCalled()
  })

  it("reports a failed same-Job receipt as unavailable", async () => {
    const f = runtime({ items: receipt(null, jobId, "failed") })
    mocks.load.mockResolvedValueOnce({ items: receipt(null, jobId, "failed"), outcomes: new Map([["call-1", "failed"]]), replayReceipts: [], evidenceObservations: [] })
    const [value] = await readSponsorshipWaitObservations(f.pool as never, task) ?? []
    expect(value?.observation).toMatchObject({ status: "unavailable", reason: "read_failed" })
  })

  it("reports a missing current Job or a failed current-material read as unavailable", async () => {
    const missing = runtime({ current: null })
    const [notFound] = await readSponsorshipWaitObservations(missing.pool as never, task) ?? []
    expect(notFound?.observation).toMatchObject({ status: "unavailable", reason: "source_missing" })

    const failed = runtime()
    mocks.getJob.mockRejectedValueOnce(new Error("private database detail"))
    const [readFailed] = await readSponsorshipWaitObservations(failed.pool as never, task) ?? []
    expect(readFailed?.observation).toMatchObject({ status: "unavailable", reason: "read_failed" })
    expect(JSON.stringify(readFailed)).not.toContain("private database detail")
  })

  it("fails closed when the owner-scoped durable Scout lookup has no matching task identity", async () => {
    const f = runtime({ taskMatches: false })
    const [value] = await readSponsorshipWaitObservations(f.pool as never, task) ?? []
    expect(value?.observation).toMatchObject({ status: "unavailable", reason: "read_failed" })
    expect(mocks.load).not.toHaveBeenCalled()
    expect(mocks.getJob).not.toHaveBeenCalled()
    const identityQuery = f.client.query.mock.calls.find(([sql]) => sql.includes('FROM "sub_agent_tasks"'))
    expect(identityQuery?.[0]).toContain('task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4 AND task."parentTaskId" = $5')
    expect(identityQuery?.[1]).toEqual([task.id, task.sessionId, task.turnId, task.rootTaskId, task.parentTaskId, task.userId, task.attemptCount])
  })

  it("rejects duplicate equal completed receipts as ambiguous", async () => {
    const items = [...receipt(job, jobId, "completed", "1"), ...receipt(job, jobId, "completed", "2")]
    const f = runtime({ items })
    mocks.load.mockResolvedValueOnce({ items, outcomes: new Map([["call-1", "completed"], ["call-2", "completed"]]), replayReceipts: [], evidenceObservations: [] })
    const [value] = await readSponsorshipWaitObservations(f.pool as never, task) ?? []
    expect(value?.observation).toMatchObject({ status: "unavailable", reason: "duplicate_receipt" })
    expect(mocks.getJob).not.toHaveBeenCalled()
  })

  it("rejects a candidate-bound jobs.get receipt whose returned Job is different", async () => {
    const mismatchedResult = { ...job, id: secondJobId }
    const items = receipt(mismatchedResult, jobId)
    const f = runtime({ items })
    mocks.load.mockResolvedValueOnce({ items, outcomes: new Map([["call-1", "completed"]]), replayReceipts: [], evidenceObservations: [] })
    const [value] = await readSponsorshipWaitObservations(f.pool as never, task) ?? []
    expect(value?.observation).toMatchObject({ status: "unavailable", reason: "wrong_job" })
    expect(mocks.getJob).not.toHaveBeenCalled()
  })

  it("does not infer a candidate mismatch from an unrelated jobs.get receipt", async () => {
    const items = receipt(job, "c999999999999999999999999")
    const f = runtime({ items })
    mocks.load.mockResolvedValueOnce({ items, outcomes: new Map([["call-1", "completed"]]), replayReceipts: [], evidenceObservations: [] })
    const [value] = await readSponsorshipWaitObservations(f.pool as never, task) ?? []
    expect(value?.observation).toMatchObject({ status: "not_checked", reason: "not_performed" })
    expect(mocks.getJob).not.toHaveBeenCalled()
  })

  it("attributes a malformed jobs.get input only to its safely identified candidate", async () => {
    const result = twoCandidateResult(), [call, receiptResult] = receipt()
    const items = [{ ...call, content: { ...call.content, input: { jobId, unexpected: true } } }, receiptResult]
    const f = runtime({ taskResult: result, items })
    const observations = await readSponsorshipWaitObservations(f.pool as never, { ...task, result }) ?? []

    expect(observations).toMatchObject([
      { jobId, observation: { status: "unavailable", reason: "invalid_receipt" } },
      { jobId: secondJobId, observation: { status: "not_checked", reason: "not_performed" } },
    ])
    expect(mocks.readSource).not.toHaveBeenCalled()
    expect(mocks.getJob).not.toHaveBeenCalled()
  })

  it("keeps archived receipt input attribution through the real loader without generic evidence", async () => {
    const result = twoCandidateResult(), reference = {
      $ref: "tool-result-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sizeBytes: 9000, sha256: "a".repeat(64),
    }
    const [call, receiptResult] = receipt(null, jobId)
    const callRow = { ...call, sessionId: task.sessionId, turnId: task.turnId, taskId: task.id, rootTaskId: task.rootTaskId,
      turnRootTaskId: task.rootTaskId, joinedStepId: call.stepId, stepStatus: "completed", status: "completed", revision: 2,
      content: { ...call.content, input: { jobId, unexpected: true } } }
    const resultRow = { ...receiptResult, sessionId: task.sessionId, turnId: task.turnId, taskId: task.id, rootTaskId: task.rootTaskId,
      turnRootTaskId: task.rootTaskId, joinedStepId: receiptResult.stepId, stepStatus: "completed", status: "completed", revision: 1,
      content: { ...receiptResult.content, output: reference } }
    const receiptRows = [callRow, resultRow]
    const events = [
      { id: "started", itemId: callRow.id, taskId: task.id, correlationId: "call-1", type: "tool_call.started", sequence: 1,
        payload: { taskId: task.id, toolCallId: "call-1", toolName: "jobs.get" } },
      { id: "completed", itemId: callRow.id, taskId: task.id, correlationId: "call-1", type: "tool_call.completed", sequence: 2,
        payload: { taskId: task.id, toolCallId: "call-1", toolName: "jobs.get", status: "completed", errorCode: null } },
    ]
    const f = runtime({ taskResult: result, items: receiptRows, receiptRows, events })
    const loader = await vi.importActual<typeof import("./task-graph-pg-verification-receipts.js")>("./task-graph-pg-verification-receipts.js")
    mocks.load.mockImplementation(loader.loadTaskGraphSponsorshipReceipts)
    const observations = await readSponsorshipWaitObservations(f.pool as never, { ...task, result }) ?? []

    expect(observations).toMatchObject([
      { jobId, observation: { status: "unavailable", reason: "invalid_receipt" } },
      { jobId: secondJobId, observation: { status: "not_checked", reason: "not_performed" } },
    ])
    expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining('SELECT item."id"'), expect.any(Array))
    expect(mocks.readSource).not.toHaveBeenCalled()
    expect(JSON.stringify(observations)).not.toContain(reference.$ref)
  })

  it("fails closed for every candidate when a malformed jobs.get target cannot be attributed", async () => {
    const result = twoCandidateResult(), [call, receiptResult] = receipt()
    const items = [{ ...call, content: { ...call.content, input: { unexpected: true } } }, receiptResult]
    const f = runtime({ taskResult: result, items })
    const observations = await readSponsorshipWaitObservations(f.pool as never, { ...task, result }) ?? []

    expect(observations).toMatchObject([
      { jobId, observation: { status: "unavailable", reason: "invalid_receipt" } },
      { jobId: secondJobId, observation: { status: "unavailable", reason: "invalid_receipt" } },
    ])
    expect(mocks.readSource).not.toHaveBeenCalled()
    expect(mocks.getJob).not.toHaveBeenCalled()
  })

  it("does not execute an accessor while classifying an unsafe jobs.get target", async () => {
    const result = twoCandidateResult(), [call, receiptResult] = receipt()
    let getterReads = 0
    const unsafeInput = Object.defineProperty({}, "jobId", { enumerable: true, get: () => { getterReads++; throw new Error("must not execute") } })
    const items = [{ ...call, content: { ...call.content, input: unsafeInput } }, receiptResult]
    const f = runtime({ taskResult: result, items })
    const observations = await readSponsorshipWaitObservations(f.pool as never, { ...task, result }) ?? []

    expect(observations.map(value => value.observation.status)).toEqual(["unavailable", "unavailable"])
    expect(getterReads).toBe(0)
    expect(mocks.readSource).not.toHaveBeenCalled()
  })

  it("does not assign a malformed foreign jobs.get input to either candidate", async () => {
    const result = twoCandidateResult(), [call, receiptResult] = receipt(null, "c999999999999999999999999")
    const items = [{ ...call, content: { ...call.content, input: { jobId: "c999999999999999999999999", unexpected: true } } }, receiptResult]
    const f = runtime({ taskResult: result, items })
    const observations = await readSponsorshipWaitObservations(f.pool as never, { ...task, result }) ?? []

    expect(observations).toMatchObject([
      { jobId, observation: { status: "not_checked", reason: "not_performed" } },
      { jobId: secondJobId, observation: { status: "not_checked", reason: "not_performed" } },
    ])
    expect(mocks.readSource).not.toHaveBeenCalled()
    expect(mocks.getJob).not.toHaveBeenCalled()
  })

  it("keeps another listed candidate's successful read from marking an untouched candidate wrong_job", async () => {
    const secondCandidate = { jobId: secondJobId, source, url: secondUrl, evidenceIds: ["second-source-evidence"] }
    const multiCandidateResult = { ...durableTaskResult, structuredResult: {
      ...structuredResult, candidates: [...structuredResult.candidates, secondCandidate],
      evidence: [...structuredResult.evidence, { id: "second-source-evidence", kind: "job", ref: secondJobId, source }],
      summary: "Two saved listings.",
    } }
    const multiCandidateTask = { ...task, result: multiCandidateResult }
    const f = runtime({ taskResult: multiCandidateResult })
    const observations = await readSponsorshipWaitObservations(f.pool as never, multiCandidateTask) ?? []

    expect(observations).toHaveLength(2)
    expect(observations[0]).toMatchObject({
      jobId, observation: { status: "inconclusive", reason: "interpretation_unverified" },
    })
    expect(observations[1]).toMatchObject({
      jobId: secondJobId, observation: { status: "not_checked", reason: "not_performed" },
    })
    expect(mocks.getJob).toHaveBeenCalledTimes(1)
    expect(mocks.getJob).toHaveBeenCalledWith(task.userId, jobId)
  })

  it("rejects stale saved material and preserves a current source only as inconclusive", async () => {
    const stale = runtime({ items: receipt({ ...job, description: "Old listing text." }) })
    mocks.readSource.mockResolvedValueOnce({ job, materialDigest: jobSourceMaterialDigest({ ...job, description: "Old listing text." }) })
    const [drifted] = await readSponsorshipWaitObservations(stale.pool as never, task) ?? []
    expect(drifted?.observation).toMatchObject({ status: "unavailable", reason: "source_drift" })

    const current = runtime()
    const [observed] = await readSponsorshipWaitObservations(current.pool as never, task) ?? []
    expect(observed?.observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
    expect(JSON.stringify(observed)).not.toContain(job.description)
    expect(JSON.stringify(observed)).not.toContain("bindingDigest")
    expect(observed?.guidance).toContain("jobs.get")

    const safe = redactDurableWaitOutput({ waitId: "wait-12345678-1234-4234-9234-123456789012", status: "ready",
      taskIds: [task.id], deadlineAt: "2026-11-27T00:00:00.000Z", matchedTaskIds: [task.id], tasks: [{ taskId: task.id,
        status: "completed", role: "scout", result: { ...durableTaskResult, sponsorshipObservations: [observed] }, failureReason: null }] }, "agent.wait", "turn") as Record<string, unknown>
    const safeResult = ((safe.tasks as Array<Record<string, unknown>>)[0]!.result) as Record<string, unknown>
    expect((safeResult.sponsorshipObservations as Array<Record<string, unknown>>)[0]).toMatchObject({ jobId, sourceRef: "saved_job_listing" })
    expect(JSON.stringify(safe)).not.toContain(job.description)
    const replay = redactDurableWaitOutput(JSON.parse(JSON.stringify(safe)), "agent.wait", "turn")
    expect(replay).toEqual(safe)
  })

  it("detects raw-source drift even when two private values redact to the same archived-style frame", async () => {
    const first = { ...job, description: "Visa sponsorship may apply. Contact alice@example.com." }
    const current = { ...job, description: "Visa sponsorship may apply. Contact bob@example.com." }
    const firstRedacted = (redactJobReadOutput(JOBS_GET_TOOL, { job: first }) as Record<string, unknown>).job
    const currentRedacted = (redactJobReadOutput(JOBS_GET_TOOL, { job: current }) as Record<string, unknown>).job
    expect(currentRedacted).toEqual(firstRedacted)
    expect(jobSourceMaterialDigest(current)).not.toBe(jobSourceMaterialDigest(first))

    const f = runtime({ current, items: receipt(firstRedacted) })
    mocks.readSource.mockResolvedValueOnce({ job: firstRedacted, materialDigest: jobSourceMaterialDigest(first) })
    const [value] = await readSponsorshipWaitObservations(f.pool as never, task) ?? []
    expect(value?.observation).toMatchObject({ status: "unavailable", reason: "source_drift" })
    expect(JSON.stringify(value)).not.toContain("alice@example.com")
    expect(JSON.stringify(value)).not.toContain("bob@example.com")
  })

  it("accepts a verified archived receipt as inconclusive without returning its listing text", async () => {
    const f = runtime({ items: receipt(job, jobId, "completed", "1", 12_000) })
    const [value] = await readSponsorshipWaitObservations(f.pool as never, task) ?? []
    expect(value?.observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
    expect(JSON.stringify(value)).not.toContain(job.description)
    expect(mocks.readSource).toHaveBeenCalledOnce()
  })

  it("keeps archive scans within the cumulative byte budget and preserves candidate order", async () => {
    const thirdJobId = "c323456789012345678901234"
    const ids = [jobId, secondJobId, thirdJobId]
    const jobs = new Map(ids.map((id, index) => [id, { ...job, id, url: `https://jobs.example/role/${index + 1}` }]))
    const candidates = ids.map((candidateId, index) => ({ jobId: candidateId, source, url: `https://jobs.example/role/${index + 1}`,
      evidenceIds: [`source-${index}`] }))
    const multiResult = { ...durableTaskResult, structuredResult: {
      ...structuredResult, candidates, evidence: candidates.map((candidate, index) => ({ id: `source-${index}`, kind: "job", ref: candidate.jobId, source })),
      summary: "Three saved listings.",
    } }
    const items = ids.flatMap((id, index) => receipt(jobs.get(id), id, "completed", String(index + 1), 1_048_576))
    const f = runtime({ taskResult: multiResult, items })
    mocks.load.mockResolvedValueOnce({ items, outcomes: new Map(ids.map((_, index) => [`call-${index + 1}`, "completed"])),
      replayReceipts: [], evidenceObservations: [] })
    mocks.readSource.mockImplementation(async (_client, _scope, id) => ({ job: jobs.get(id), materialDigest: jobSourceMaterialDigest(jobs.get(id)) }))
    mocks.getJob.mockImplementation(async (_userId, id) => jobs.get(id))

    const observations = await readSponsorshipWaitObservations(f.pool as never, { ...task, result: multiResult }) ?? []
    expect(observations.map(entry => entry.jobId)).toEqual(ids)
    expect(observations.map(entry => entry.observation.status)).toEqual(["inconclusive", "inconclusive", "unavailable"])
    expect(observations[2]?.observation).toMatchObject({ reason: "read_failed" })
    expect(mocks.readSource).toHaveBeenCalledTimes(2)
  })

  it("uses a caller-owned tenant client without beginning, committing, or releasing it", async () => {
    const f = runtime({ callCount: 0, resultCount: 0 })
    const observations = await readSponsorshipWaitObservationsWithClient(f.client as never, task)
    expect(observations?.[0]?.observation).toMatchObject({ status: "not_checked", reason: "not_performed" })
    const sql = f.client.query.mock.calls.map(([statement]) => statement)
    expect(sql.some(statement => statement.startsWith("BEGIN") || statement === "COMMIT" || statement === "ROLLBACK")).toBe(false)
    expect(f.client.release).not.toHaveBeenCalled()
  })

  it("rolls back an owned read failure to its savepoint and keeps the caller client usable", async () => {
    const f = runtime({ failTaskLookup: true })
    const observations = await readSponsorshipWaitObservationsWithClient(f.client as never, task)
    expect(observations?.[0]?.observation).toMatchObject({ status: "unavailable", reason: "read_failed" })
    expect(JSON.stringify(observations)).not.toContain("private owned-read SQL detail")

    const later = await f.client.query("SELECT 1")
    expect(later.rows).toEqual([{ value: 1 }])
    const sql = f.client.query.mock.calls.map(([statement]) => statement)
    const savepoint = sql.indexOf("SAVEPOINT sponsorship_wait_observations")
    const failedRead = sql.findIndex(statement => statement.includes('FROM "sub_agent_tasks"'))
    const rollback = sql.indexOf("ROLLBACK TO SAVEPOINT sponsorship_wait_observations")
    const release = sql.indexOf("RELEASE SAVEPOINT sponsorship_wait_observations")
    const laterQuery = sql.indexOf("SELECT 1")
    expect(savepoint).toBeGreaterThanOrEqual(0)
    expect(failedRead).toBeGreaterThan(savepoint)
    expect(rollback).toBeGreaterThan(failedRead)
    expect(release).toBeGreaterThan(rollback)
    expect(laterQuery).toBeGreaterThan(release)
  })
})
