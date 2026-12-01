import { describe, expect, it, vi } from "vitest"
import type { TurnEngineToolResult } from "../turns/turn-engine-tool-types.js"
import type { ChildToolReplayReceipt } from "../turns/turn-execution-options.js"
import { trackChildArchivedJobEvidence } from "./child-archived-job-evidence.js"
import { createObservedEvidenceIndex } from "./child-evidence.js"

const jobId = "c" + "j".repeat(24)
const lease = { id: "scout", userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root",
  attemptCount: 2, signal: new AbortController().signal }
const output = { $ref: "tool-result-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sizeBytes: 9000, sha256: "a".repeat(64) }
const result: TurnEngineToolResult = { id: "call", toolName: "jobs.get", toolVersion: "1", status: "completed", output, errorCode: null }
const receipt: ChildToolReplayReceipt = {
  userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: lease.rootTaskId, taskId: lease.id,
  attempt: lease.attemptCount, stepId: "step", toolCallId: result.id, toolName: result.toolName, input: { jobId },
  callItem: { id: "call-item", revision: 1 }, resultItem: { id: "result-item", revision: 1 },
  result: { status: "completed", output, errorCode: null },
}
const jobObservation = { id: "observation", content: { output: { job: { id: jobId, source: "greenhouse", location: "Dublin" } } } }

describe("trackChildArchivedJobEvidence", () => {
  it("requests only persisted evidence and leaves the tool result untouched", async () => {
    const read = vi.fn(async () => [jobObservation])
    const index = createObservedEvidenceIndex()
    const tracker = trackChildArchivedJobEvidence(read, lease)!
    tracker.observe(result)

    expect(index.entries.size).toBe(0)
    expect(read).not.toHaveBeenCalled()
    await tracker.bind(index)

    expect(read).toHaveBeenCalledTimes(1)
    expect([...index.entries.values()]).toEqual([{ id: `read:job:${jobId}`, kind: "job", ref: jobId, source: "greenhouse" }])
    expect(result.output).toBe(output)
  })

  it("avoids a second read for inline, unsupported, bare or failed observations", async () => {
    const read = vi.fn(async () => [jobObservation])
    const tracker = trackChildArchivedJobEvidence(read, lease)!
    tracker.observe({ ...result, output: { job: { id: jobId } } })
    tracker.observe({ ...result, output: { $ref: output.$ref } })
    tracker.observe({ ...result, toolName: "jobs.discover" })
    tracker.observe({ ...result, toolVersion: "2" })
    tracker.observe({ ...result, status: "failed", errorCode: "tool_execution_failed" })
    await tracker.bind(createObservedEvidenceIndex())
    expect(read).not.toHaveBeenCalled()
  })

  it("keeps a fallback evidence label separate from a missing observed source", async () => {
    const read = async () => [{ id: "observation", content: { output: {
      job: { id: jobId, source: "jobs.read", observedSource: null, location: "Dublin" },
    } } }]
    const index = createObservedEvidenceIndex(), tracker = trackChildArchivedJobEvidence(read, lease)!
    tracker.observe(result)
    await tracker.bind(index)
    expect([...index.entries.values()]).toEqual([{ id: `read:job:${jobId}`, kind: "job", ref: jobId, source: "jobs.read" }])
    expect(index.jobFacts.facts.get(jobId)).toEqual({ source: null, location: "dublin", locationEvidenceStatus: "verified" })
  })

  it("recognizes only a replay receipt scoped to the current Child attempt", async () => {
    const read = vi.fn(async () => [jobObservation])
    const tracker = trackChildArchivedJobEvidence(read, lease)!
    const index = createObservedEvidenceIndex()
    await tracker.bind(index, [{ ...receipt, attempt: 1 }, { ...receipt, taskId: "foreign-task" }, { ...receipt, turnId: "foreign-turn" }])
    expect(read).not.toHaveBeenCalled()
    await tracker.bind(index, [receipt])
    expect(read).toHaveBeenCalledTimes(1)
    expect(index.entries.size).toBe(1)
  })

  it("does not enrich the result when scoped archive verification fails", async () => {
    const read = vi.fn(async () => { throw new Error("archive unavailable") })
    const tracker = trackChildArchivedJobEvidence(read, lease)!
    const index = createObservedEvidenceIndex()
    tracker.observe(result)
    await tracker.bind(index)
    expect(index.entries.size).toBe(0)
    expect(read).toHaveBeenCalledTimes(1)
  })
})
