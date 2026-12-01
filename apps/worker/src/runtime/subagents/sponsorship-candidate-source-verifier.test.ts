import { beforeEach, describe, expect, it, vi } from "vitest"
import { jobSourceMaterialDigest } from "../tools/job-source-proof.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { readSponsorshipReviewerSourceWithClient, readSponsorshipTaskObservationsWithClient,
  type SponsorshipCandidateSourceTask } from "./sponsorship-candidate-source-verifier.js"

const mocks = vi.hoisted(() => ({ load: vi.fn(), getJob: vi.fn(), readSource: vi.fn() }))
vi.mock("./task-graph-pg-verification-receipts.js", () => ({ loadTaskGraphSponsorshipReceipts: mocks.load }))
vi.mock("../tools/read-data-source.js", () => ({ createPostgresReadToolDataSource: () => ({ getJob: mocks.getJob }) }))
vi.mock("./sponsorship-source-proof-reader.js", async () => ({
  ...(await vi.importActual<typeof import("./sponsorship-source-proof-reader.js")>("./sponsorship-source-proof-reader.js")),
  readSponsorshipSourceProofWithClient: mocks.readSource,
}))

const jobId = "c123456789012345678901234", secondJobId = "c223456789012345678901234", thirdJobId = "c323456789012345678901234"
const job = { id: jobId, company: "Example Ltd", description: `RAW LISTING: sponsorship is considered for this role in Ireland. ${"x".repeat(1600)}`,
  keywords: null, location: "Dublin", role: "Software Engineer", salary: null, score: null,
  source: "greenhouse", status: "active", url: "https://jobs.example/role/123" }
const candidates = [jobId].map(id => ({ jobId: id, source: job.source, url: job.url, evidenceIds: ["evidence-1"] }))
const structuredResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", candidates,
  evidence: [{ id: "evidence-1", kind: "job", ref: jobId, source: job.source }], summary: "Saved listing." }
const result = { status: "completed", finalText: "Scout result", structuredResult }
const task: SponsorshipCandidateSourceTask = { id: "subagent-12345678-1234-4234-9234-123456789012", userId: "user-1", sessionId: "session-1", turnId: "turn-1",
  rootTaskId: "root-1", parentTaskId: "root-1", role: "scout", taskType: "job_discovery", status: "completed", attemptCount: 1,
  context: {}, result }
const callId = "jobs-get-call"
const callItem = { id: "call-item", revision: 2, stepId: "step-1", attempt: 1, ordinal: 0, type: "tool_call",
  content: { toolCallId: callId, toolName: "jobs.get", toolVersion: "1", status: "completed", errorCode: null, input: { jobId } } }
function resultItem(output: unknown = { job }) {
  return { id: "result-item", revision: 1, stepId: "step-1", attempt: 1, ordinal: 0, type: "tool_result",
    content: { toolCallId: callId, output, errorCode: null } }
}
const receiptSet = { items: [callItem, resultItem()], outcomes: new Map([[callId, "completed"]]), replayReceipts: [], evidenceObservations: [] }

function runtime(input: { taskRow?: Record<string, unknown>; taskResult?: unknown; count?: { callCount: number; resultCount: number } } = {}) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('FROM "sub_agent_tasks" AS task JOIN "agent_sessions"')) return { rows: [input.taskRow ?? {
      id: task.id, userId: task.userId, sessionId: task.sessionId, turnId: task.turnId, rootTaskId: task.rootTaskId,
      parentTaskId: task.parentTaskId, role: task.role, taskType: task.taskType, status: task.status, attemptCount: task.attemptCount,
      context: task.context, result: input.taskResult ?? task.result,
    }] }
    if (sql.includes("COUNT(*) FILTER")) return { rows: [input.count ?? { callCount: 1, resultCount: 1 }] }
    throw new Error("unexpected candidate source query")
  })
  mocks.load.mockResolvedValue(receiptSet)
  mocks.getJob.mockResolvedValue(job)
  mocks.readSource.mockResolvedValue({ job: { ...job, description: "redacted archived listing" }, materialDigest: jobSourceMaterialDigest(job) })
  return { query, client: { query } as never }
}

describe("canonical sponsorship candidate source verifier", () => {
  beforeEach(() => { mocks.load.mockReset(); mocks.getJob.mockReset(); mocks.readSource.mockReset() })

  it("returns exact current Job bytes only through the job-scoped Reviewer reader", async () => {
    const f = runtime()
    const source = await readSponsorshipReviewerSourceWithClient(f.client, task, jobId)

    expect(source).toEqual({ job, materialDigest: `sha256:${jobSourceMaterialDigest(job)}`, scoutResultDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      sourceReceiptDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) })
    expect(source?.job.description).toBe(job.description)
    expect(source?.job.description).not.toBe("redacted archived listing")
    expect(mocks.readSource).toHaveBeenCalledWith(f.client, expect.objectContaining({ taskId: task.id, attemptCount: 1 }), jobId, expect.anything())
  })

  it("refuses wrong source URLs, stale material, and changed durable Scout results", async () => {
    const wrongUrl = runtime()
    mocks.readSource.mockResolvedValueOnce({ job: { ...job, url: "https://jobs.example/other" }, materialDigest: jobSourceMaterialDigest(job) })
    expect(await readSponsorshipReviewerSourceWithClient(wrongUrl.client, task, jobId)).toBeUndefined()
    expect(mocks.getJob).not.toHaveBeenCalled()

    const drift = runtime()
    mocks.readSource.mockResolvedValueOnce({ job, materialDigest: jobSourceMaterialDigest({ ...job, description: "old listing" }) })
    expect(await readSponsorshipReviewerSourceWithClient(drift.client, task, jobId)).toBeUndefined()

    const changed = runtime({ taskRow: { id: task.id, userId: task.userId, sessionId: task.sessionId, turnId: task.turnId,
      rootTaskId: task.rootTaskId, parentTaskId: task.parentTaskId, role: task.role, taskType: task.taskType,
      status: task.status, attemptCount: 2, context: task.context, result: task.result } })
    await expect(readSponsorshipReviewerSourceWithClient(changed.client, task, jobId)).rejects.toThrow("sponsorship_task_scope_invalid")
  })

  it.each(["inline", "archived"] as const)("returns one prefixed digest for %s Reviewer source receipts", async kind => {
    const f = runtime()
    const output = kind === "inline" ? { job } : { $ref: "tool-result-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      sizeBytes: 16_384, sha256: "a".repeat(64) }
    mocks.load.mockResolvedValueOnce({ ...receiptSet, items: [callItem, resultItem(output)] })

    const source = await readSponsorshipReviewerSourceWithClient(f.client, task, jobId)

    expect(source?.materialDigest).toBe(`sha256:${jobSourceMaterialDigest(job)}`)
    expect(source?.scoutResultDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(source?.sourceReceiptDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
  })

  it("keeps bounded archived resolution in candidate order and gives ordinary callers only inconclusive excerpts", async () => {
    const ids = [jobId, secondJobId, thirdJobId]
    const jobs = ids.map((id, index) => ({ ...job, id, url: `https://jobs.example/role/${index + 1}` }))
    const resultForAll = { ...result, structuredResult: { ...structuredResult,
      candidates: ids.map((id, index) => ({ jobId: id, source: job.source, url: jobs[index]!.url, evidenceIds: [`e-${index}`] })),
      evidence: ids.map((id, index) => ({ id: `e-${index}`, kind: "job", ref: id, source: job.source })) } }
    const scout = { ...task, result: resultForAll }
    const output = { $ref: "tool-result-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sizeBytes: 1_048_576, sha256: "a".repeat(64) }
    const items = ids.flatMap((id, index) => [
      { ...callItem, id: `call-${index}`, content: { ...callItem.content, toolCallId: `call-${index}`, input: { jobId: id } } },
      { ...resultItem(output), id: `result-${index}`, content: { ...resultItem(output).content, toolCallId: `call-${index}` } },
    ])
    const outcomes = new Map(ids.map((_, index) => [`call-${index}`, "completed"]))
    const f = runtime({ taskResult: resultForAll })
    mocks.load.mockResolvedValueOnce({ items, outcomes, replayReceipts: [], evidenceObservations: [] })
    mocks.getJob.mockImplementation(async (_userId: string, id: string) => jobs[ids.indexOf(id)] ?? null)
    mocks.readSource.mockImplementation(async (_client: unknown, _scope: unknown, id: string) => ({
      job: jobs[ids.indexOf(id)]!, materialDigest: jobSourceMaterialDigest(jobs[ids.indexOf(id)]),
    }))
    const bound = await readSponsorshipTaskObservationsWithClient(f.client, scout)

    expect(bound?.map(item => item.jobId)).toEqual(ids)
    expect(bound?.map(item => item.observation.status)).toEqual(["inconclusive", "inconclusive", "unavailable"])
    expect(bound?.[2]?.observation).toMatchObject({ status: "unavailable", reason: "read_failed" })
    expect(JSON.stringify(bound)).not.toContain(job.description)
    expect(bound?.[0]?.observation).toMatchObject({ sourceContext: { descriptionExcerpt: expect.any(String) } })
    if (bound?.[0]?.observation.status === "inconclusive") {
      expect(Buffer.byteLength(bound[0].observation.sourceContext.descriptionExcerpt, "utf8")).toBe(1024)
    }
    expect(mocks.readSource).toHaveBeenCalledTimes(2)
  })
})
