import type { HarnessModelRequest, ModelStreamEvent } from "@jobcopilot/agent-model"
import type { Pool } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { buildCertifiedHistoryScoutResult, classifyCertifiedHistoryScoutDiagnostic, createCertifiedHistoryModelScript, startCertifiedHistoryCurrentTurn } from "./root-task-history-certified-read.fixture.js"
import { createObservedEvidenceIndex, recordReadToolOutput } from "../subagents/child-evidence.js"
import { parseAndBindStructuredResultOutcome } from "../subagents/child-structured-result-outcome.js"
import { redactJobReadOutput } from "../tools/job-read-output-redaction.js"

const mocks = vi.hoisted(() => ({ start: vi.fn(), claim: vi.fn(), release: vi.fn(), runtime: vi.fn(), close: vi.fn(), query: vi.fn(), done: vi.fn() }))
vi.mock("@/lib/agent/control-plane/commands/agent-command-service", () => ({
  AgentCommandService: class { start = mocks.start },
}))
vi.mock("../turns/lease.js", () => ({ claimTurnLease: mocks.claim, releaseTurnLease: mocks.release }))
vi.mock("../canonical-turn-runtime.js", () => ({ createCanonicalTurnRuntime: mocks.runtime }))
vi.mock("../subagents/pg-task-graph-command-port.js", () => ({ createPgTaskGraphCommandPort: () => ({}) }))

const emptyRequest = { messages: [], tools: [], signal: new AbortController().signal } as unknown as HarnessModelRequest

describe("certified Scout model-visible evidence", () => {
  const id = "00000000-0000-4000-8000-000000000000"
  const input = { target: "Software Engineer", location: "Dublin", limit: 10 }
  const job = { id, source: "greenhouse", url: "https://jobs.example.invalid/fixture-role", location: "Dublin" }
  const call = { role: "assistant", content: [{ type: "tool_use", id: "certified-history-search", name: "jobs.search", input }] }
  const result = (output: unknown, isError = false) => ({ role: "tool", content: [{ type: "tool_result",
    toolUseId: "certified-history-search", content: JSON.stringify(output), isError }] })
  const request = (...messages: unknown[]) => ({ messages } as Pick<HarnessModelRequest, "messages">)

  it("uses genuine redaction and binds observed facts through the production matcher", () => {
    const raw = { jobs: [job], page: 1, hasMore: false }
    expect(redactJobReadOutput("jobs.search", { ...raw, jobs: [{ ...job, id: `prefix-${id}` }] })).toBe("[REDACTED]")
    const safe = redactJobReadOutput("jobs.search", raw)
    expect(safe).toMatchObject({ jobs: [{ id, source: "greenhouse", url: job.url }] })
    const text = buildCertifiedHistoryScoutResult(request(call, result(safe)))
    const index = createObservedEvidenceIndex()
    recordReadToolOutput(index, "jobs.search", safe)
    expect(parseAndBindStructuredResultOutcome(text, "scout", index)).toMatchObject({ kind: "valid", result: {
      candidates: [{ jobId: id, source: "greenhouse", url: job.url, evidenceIds: [`read:job:${id}`] }],
    } })
    const tampered = JSON.parse(text) as { candidates: Array<{ source: string; jobId: string }> }
    tampered.candidates[0]!.source = "other"
    expect(parseAndBindStructuredResultOutcome(JSON.stringify(tampered), "scout", index)).toMatchObject({ kind: "invalid" })
    tampered.candidates[0]!.source = "greenhouse"; tampered.candidates[0]!.jobId = "other"
    expect(parseAndBindStructuredResultOutcome(JSON.stringify(tampered), "scout", index)).toMatchObject({ kind: "invalid" })
  })

  it("rejects missing, duplicate, error, out-of-order, redacted and mismatched observations", () => {
    const valid = { jobs: [job], page: 1, hasMore: false }
    const badCall = { ...call, content: [{ ...call.content[0], input: { ...input, location: "Elsewhere" } }] }
    for (const messages of [[call], [result(valid), call], [call, call, result(valid)], [call, result(valid), result(valid)],
      [call, result(valid, true)], [call, { ...result(valid), role: "user" }], [call, result("[REDACTED]")], [call, result({ jobs: [] })],
      [call, { role: "tool", content: [{ type: "tool_result", toolUseId: "certified-history-search", content: "{" }] }],
      [call, result({ jobs: [{ ...job, id: `prefix-${id}` }] })], [call, result({ jobs: [job, job] })],
      [call, result({ jobs: [{ ...job, source: "other" }] })], [call, result({ jobs: [{ ...job, url: "[REDACTED]" }] })],
      [badCall, result(valid)]]) {
      expect(() => buildCertifiedHistoryScoutResult(request(...messages))).toThrow("certified_history_search_unavailable")
    }
  })
})

describe("bounded Scout diagnostics", () => {
  it("keeps only allowlisted labels and bounded counts", () => {
    expect(classifyCertifiedHistoryScoutDiagnostic({ rounds: 2, execution: "returned", errorName: "TurnEngineError",
      errorCode: "42501", failureReason: "invalid_structured_result", structuredFailure: "evidence_binding_invalid",
      searchCalls: 1, searchCompleted: 0, searchResults: 9, searchSucceeded: -1, reason: "session_pause_requested" })).toEqual({
      rounds: "2", execution: "returned", errorName: "TurnEngineError", errorCode: "42501",
      failureReason: "invalid_structured_result", structuredFailure: "evidence_binding_invalid",
      searchCalls: "1", searchCompleted: "0", searchResults: "many", searchSucceeded: "unknown", reason: "session_pause_requested",
    })
  })

  it.each([[0, "0"], [1, "1"], [2, "2"], [3, "more"], [-1, "unknown"]] as const)("classifies model round %s as %s", (rounds, expected) => {
    expect(classifyCertifiedHistoryScoutDiagnostic({ rounds, execution: "not_called", errorName: null, errorCode: null,
      failureReason: null, structuredFailure: null, searchCalls: 0, searchCompleted: 0, searchResults: 0,
      searchSucceeded: 0, reason: null }).rounds).toBe(expected)
  })

  it("never serializes unrecognized or adversarial inputs", () => {
    const secret = "private payload 9ab3"
    const bad = { toString() { throw new Error(secret) } }
    const result = classifyCertifiedHistoryScoutDiagnostic({ rounds: Number.NaN, execution: secret,
      errorName: bad, errorCode: secret, failureReason: secret, structuredFailure: secret,
      searchCalls: Number.MAX_SAFE_INTEGER + 1, searchCompleted: -1, searchResults: 0.1, searchSucceeded: Infinity, reason: secret })
    expect(result).toEqual({ rounds: "unknown", execution: "other", errorName: "other", errorCode: "other",
      failureReason: "other", structuredFailure: "other", searchCalls: "unknown", searchCompleted: "unknown",
      searchResults: "unknown", searchSucceeded: "unknown", reason: "other" })
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(classifyCertifiedHistoryScoutDiagnostic({ rounds: 0, execution: null, errorName: undefined, errorCode: null,
      failureReason: null, structuredFailure: undefined, searchCalls: 0, searchCompleted: 0, searchResults: 0,
      searchSucceeded: 0, reason: null })).toMatchObject({ execution: "none", errorName: "none", errorCode: "none",
      failureReason: "none", structuredFailure: "none", reason: "none" })
  })
})

function requestWithPlanResults(outputs: readonly unknown[]): HarnessModelRequest {
  return {
    ...emptyRequest,
    messages: [{ role: "user", content: outputs.map(output => ({
      type: "tool_result", toolUseId: "certified-history-plan", content: JSON.stringify(output),
    })) }],
  } as unknown as HarnessModelRequest
}

async function collect(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

describe("certified history scripted model", () => {
  it("emits a plan request for one Scout using the specified goal", async () => {
    const script = createCertifiedHistoryModelScript({ goal: "Find local evidence", releaseAfterWait: Promise.resolve() })
    const events = await collect(script.adapter.stream(emptyRequest))
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      type: "tool_call_completed", callId: "certified-history-plan", name: "agent.plan",
      arguments: { expectedRevision: 0, nodes: [{ key: "scout", goal: "Find local evidence" }] },
    })
    expect(events[1]).toEqual({ type: "completed", finishReason: "tool_calls" })
  })

  it("fails closed when the next request lacks a matching plan result", async () => {
    const script = createCertifiedHistoryModelScript({ goal: "Find local evidence", releaseAfterWait: Promise.resolve() })
    await collect(script.adapter.stream(emptyRequest))
    await expect(collect(script.adapter.stream(emptyRequest))).rejects.toThrow()
  })

  it("waits only for the Scout identified by the accepted plan result", async () => {
    const script = createCertifiedHistoryModelScript({ goal: "Find local evidence", releaseAfterWait: Promise.resolve() })
    await collect(script.adapter.stream(emptyRequest))
    const events = await collect(script.adapter.stream(requestWithPlanResults([
      { status: "accepted", nodes: [{ key: "scout", taskId: "synthetic-scout-task" }] },
    ])))
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      type: "tool_call_completed", callId: "certified-history-wait", name: "agent.wait",
      arguments: { taskIds: ["synthetic-scout-task"], mode: "all" },
    })
    expect(events[1]).toEqual({ type: "completed", finishReason: "tool_calls" })
  })

  it.each([
    [{ status: "accepted", nodes: [{ key: "scout", taskId: "one" }] },
      { status: "accepted", nodes: [{ key: "scout", taskId: "one" }] }],
    [{ status: "rejected", nodes: [{ key: "scout", taskId: "one" }] }],
    [{ status: "accepted", nodes: [{ key: "other", taskId: "one" }] }],
    [{ status: "accepted", nodes: [{ key: "scout", taskId: "one" }, { key: "scout", taskId: "two" }] }],
  ])("rejects an ambiguous or wrong plan result (%#)", async (...outputs) => {
    const script = createCertifiedHistoryModelScript({ goal: "Find local evidence", releaseAfterWait: Promise.resolve() })
    await collect(script.adapter.stream(emptyRequest))
    await expect(collect(script.adapter.stream(requestWithPlanResults(outputs)))).rejects.toThrow()
  })

  it("releases the resumed model only when its barrier opens", async () => {
    let release!: () => void
    const script = createCertifiedHistoryModelScript({ goal: "Find local evidence", releaseAfterWait: new Promise(resolve => { release = resolve }) })
    await collect(script.adapter.stream(emptyRequest))
    await collect(script.adapter.stream(requestWithPlanResults([{ status: "accepted", nodes: [{ key: "scout", taskId: "one" }] }])))
    const resumed = collect(script.adapter.stream(emptyRequest))
    await script.resumeReached
    release()
    expect(await resumed).toEqual([{ type: "text_delta", text: "The local fixture completed." }, { type: "completed", finishReason: "stop" }])
    await expect(collect(script.adapter.stream(emptyRequest))).rejects.toThrow("certified_history_unexpected_model_request")
  })

  it("joins the held model when its execution is aborted", async () => {
    const script = createCertifiedHistoryModelScript({ goal: "Find local evidence", releaseAfterWait: new Promise(() => undefined) })
    await collect(script.adapter.stream(emptyRequest))
    await collect(script.adapter.stream(requestWithPlanResults([{ status: "accepted", nodes: [{ key: "scout", taskId: "one" }] }])))
    const controller = new AbortController()
    const resumed = collect(script.adapter.stream({ ...emptyRequest, signal: controller.signal }))
    await script.resumeReached
    controller.abort()
    await expect(resumed).rejects.toThrow("certified_history_script_aborted")
  })
})

describe("current certified history fixture orchestration", () => {
  const lease = { turnId: "turn", sessionId: "session", userId: "owner", ownerId: "worker", leaseVersion: 1 }
  const pool = { query: mocks.query } as unknown as Pool
  const input = { pool, prisma: {}, userId: "owner", sessionId: "session", goal: "Find local evidence" }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.start.mockResolvedValue({ disposition: "started", turnId: lease.turnId })
    mocks.claim.mockResolvedValue(lease)
    mocks.release.mockResolvedValue(true)
    mocks.close.mockResolvedValue(undefined)
    mocks.query.mockImplementation(async (sql: string) => sql.includes('SELECT root.')
      ? { rows: [{ rootTaskId: "root", rootAttemptCount: 1, stepId: "step" }], rowCount: 1 }
      : { rows: [{}], rowCount: 1 })
    mocks.runtime.mockImplementation(async (_pool: unknown, options: { modelRuntimeFactory: () => { adapter: { stream(request: HarnessModelRequest): AsyncIterable<ModelStreamEvent> } } }) => ({
      execute: async ({ signal }: { signal: AbortSignal }) => {
        try { await collect(options.modelRuntimeFactory().adapter.stream({ ...emptyRequest, signal })) }
        finally { mocks.done() }
      },
      close: mocks.close,
    }))
  })

  it("returns the scoped identity and joins the aborted execution before closing", async () => {
    const current = await startCertifiedHistoryCurrentTurn(input)
    expect(current).toMatchObject({ lease, rootTaskId: "root", rootAttemptCount: 1, stepId: "step" })
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner", sessionId: "session", source: "user" }))
    expect(mocks.claim).toHaveBeenCalledWith(pool, expect.objectContaining({ turnId: "turn", sessionId: "session" }))
    expect(mocks.query.mock.calls[0]?.[1]).toEqual(["turn", "session", "owner", "worker", 1])
    await Promise.all([current.close(), current.close()])
    expect(mocks.close).toHaveBeenCalledOnce()
    expect(mocks.release).toHaveBeenCalledWith(pool, lease, "queued")
    expect(mocks.done.mock.invocationCallOrder[0]).toBeLessThan(mocks.close.mock.invocationCallOrder[0]!)
    expect(mocks.close.mock.invocationCallOrder[0]).toBeLessThan(mocks.release.mock.invocationCallOrder[0]!)
    await current.close()
    expect(mocks.close).toHaveBeenCalledOnce()
  })

  it("releases the lease when runtime startup fails", async () => {
    mocks.runtime.mockRejectedValueOnce(new Error("runtime unavailable"))
    await expect(startCertifiedHistoryCurrentTurn(input)).rejects.toThrow("runtime unavailable")
    expect(mocks.release).toHaveBeenCalledWith(pool, lease, "queued")
    expect(mocks.close).not.toHaveBeenCalled()
  })

  it("reports an unconfirmed lease release rather than claiming cleanup succeeded", async () => {
    mocks.release.mockResolvedValueOnce(false)
    const current = await startCertifiedHistoryCurrentTurn(input)
    await expect(current.close()).rejects.toThrow("certified_history_current_release_unconfirmed")
    expect(mocks.done.mock.invocationCallOrder[0]).toBeLessThan(mocks.close.mock.invocationCallOrder[0]!)
    expect(mocks.release).toHaveBeenCalledOnce()
  })
})
