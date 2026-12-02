import { fileURLToPath } from "node:url"
import { Value } from "@sinclair/typebox/value"
import { describe, expect, it } from "vitest"
import { WaitSubagentsInputSchema } from "../tools/coordination-tools"

const modulePath = fileURLToPath(new URL("./root-task-history-owner-build-v3-plan-child.fixture.mjs", import.meta.url))
const modeModulePath = fileURLToPath(new URL("./root-task-history-owner-build-v3-restart-mode.fixture.mjs", import.meta.url))
const fixture = await import(modulePath) as unknown as {
  createOwnerBuildChildAdapter(input: unknown, task: unknown, profile: unknown, usage: unknown): {
    stream(request: unknown): AsyncIterable<unknown>
  }
  ownerBuildV3PlanChildWait(input: unknown, taskId: string, request: unknown, usage: unknown): AsyncIterable<unknown>
  ownerBuildV3FreshChildFinal(input: unknown, taskId: string, initialWait: unknown, resumedWait: unknown): unknown
}
const modeFixture = await import(modeModulePath) as unknown as { ownerBuildFixtureInput(input: unknown): unknown }
const jobId = "a0f4e3b2-cd14-4a2d-8c6b-1e7a9d2f3c40"
const taskId = "probe-analyst-task"
const input = { mode: "native-v3-b", ownerId: "probe-owner", probeSessionId: "probe-session", probeJobId: jobId }
const task = { userId: input.ownerId, sessionId: input.probeSessionId, role: "analyst", taskType: "job_analysis" }
const profile = { nativeTools: true, structuredOutput: false }
const usage = { type: "usage", inputTokens: 1, outputTokens: 1 }
const job = { id: jobId, source: "greenhouse", status: "saved", role: "Platform Engineer", company: "Synthetic Probe" }

async function collect(stream: AsyncIterable<unknown>) {
  const result: unknown[] = []
  for await (const part of stream) result.push(part)
  return result
}

function requestWithJob(value: unknown, toolUseId = "owner-build-probe-job") {
  return { messages: [{ content: [{ type: "tool_result", toolUseId, isError: false,
    content: JSON.stringify(value) }] }] }
}

function readyWait(result: unknown = { structuredResult: {
  schemaVersion: "agent-harness.v2.subagent.result", role: "analyst", status: "completed",
  summary: "Current Platform Engineer role at Synthetic Probe was assessed.",
  findings: [{ jobId, score: 8, evidenceIds: ["read:job:" + jobId] }],
  evidence: [{ id: "read:job:" + jobId, kind: "job", ref: jobId, source: "greenhouse" }],
} }) {
  return { waitId: "durable-wait-1", status: "ready", targetTaskIds: [taskId], matchedTaskIds: [taskId],
    tasks: [{ taskId, status: "completed", role: "analyst", result }] }
}

describe("owner build fresh planned child fixture", () => {
  it("requires a distinct probe Job in the closed native v3-b input", () => {
    const closed = { mode: "native-v3-b", ownerId: input.ownerId, probeGoal: "probe goal",
      sourceSessionId: "source-session", probeSessionId: input.probeSessionId, probeJobId: jobId, coldSessionId: "cold-session" }
    expect(modeFixture.ownerBuildFixtureInput(closed)).toEqual(closed)
    const missing = Object.fromEntries(Object.entries(closed).filter(([key]) => key !== "probeJobId"))
    expect(() => modeFixture.ownerBuildFixtureInput(missing)).toThrow("owner_build_fixture_input_invalid")
    expect(() => modeFixture.ownerBuildFixtureInput({ ...closed, probeJobId: "bad-id" }))
      .toThrow("owner_build_fixture_input_invalid")
    expect(() => modeFixture.ownerBuildFixtureInput({ ...closed, extra: true }))
      .toThrow("owner_build_fixture_input_invalid")
  })

  it("only constructs a current-job Analyst under the exact v3 probe scope", () => {
    expect(() => fixture.createOwnerBuildChildAdapter(input, task, profile, usage)).not.toThrow()
    for (const change of [
      { input: { ...input, ownerId: "other-owner" } },
      { input: { ...input, probeSessionId: "other-session" } },
      { input: { ...input, probeJobId: "not-a-uuid" } },
      { task: { ...task, role: "scout" } },
      { task: { ...task, taskType: "search" } },
    ]) {
      expect(() => fixture.createOwnerBuildChildAdapter(change.input ?? input, change.task ?? task, profile, usage))
        .toThrow("owner_build_fresh_child_scope_invalid")
    }
  })

  it("reads the exact probe Job through jobs.get before returning a typed result grounded in it", async () => {
    const adapter = fixture.createOwnerBuildChildAdapter(input, task, profile, usage)
    const first = await collect(adapter.stream({ messages: [] })) as Array<Record<string, unknown>>
    expect(first).toContainEqual({ type: "tool_call_completed", callId: "owner-build-probe-job", name: "jobs.get", arguments: { jobId } })
    const second = await collect(adapter.stream(requestWithJob({ job }))) as Array<Record<string, unknown>>
    const result = JSON.parse(String(second.find(part => part.type === "text_delta")?.text)) as Record<string, unknown>
    expect(result).toMatchObject({ schemaVersion: "agent-harness.v2.subagent.result", role: "analyst", status: "completed",
      summary: "Current Platform Engineer role at Synthetic Probe was assessed.",
      findings: [{ jobId }], evidence: [{ id: "read:job:" + jobId, ref: jobId, source: "greenhouse" }] })
    await expect(collect(adapter.stream(requestWithJob({ job: { ...job, id: "foreign-job" } }))))
      .rejects.toThrow("owner_build_fresh_child_job_unbound")
  })

  it("preserves the original source-A child result shape", async () => {
    const sourceInput = { mode: "native-v3-a", ownerId: input.ownerId, sourceSessionId: task.sessionId,
      historyJobId: jobId }
    const adapter = fixture.createOwnerBuildChildAdapter(sourceInput, task, profile, usage)
    const first = await collect(adapter.stream({ messages: [] })) as Array<Record<string, unknown>>
    expect(first).toContainEqual({ type: "tool_call_completed", callId: "owner-build-source-job", name: "jobs.get", arguments: { jobId } })
    const second = await collect(adapter.stream(requestWithJob({ job: { id: jobId, source: "greenhouse" } }, "owner-build-source-job"))) as Array<Record<string, unknown>>
    const result = JSON.parse(String(second.find(part => part.type === "text_delta")?.text)) as Record<string, unknown>
    expect(result.summary).toBe("Assessed one saved role.")
    expect(result.findings).toEqual([{ jobId, score: 8, evidenceIds: ["read:job:" + jobId] }])
  })

  it("waits on the one accepted child using the same Root Turn before completing", async () => {
    const request = { metadata: { turnId: "probe-turn" }, messages: [] }
    const parts = await collect(fixture.ownerBuildV3PlanChildWait(input, taskId, request, usage)) as Array<Record<string, unknown>>
    const wait = parts.find(part => part.type === "tool_call_completed" && part.name === "agent.wait")
    expect(wait).toMatchObject({ callId: "owner-build-child-wait", arguments: {
      idempotencyKey: "owner-build-child-wait:probe-turn", taskIds: [taskId], mode: "all", timeoutMs: 30_000,
    } })
    const args = wait && typeof wait.arguments === "object" ? wait.arguments : undefined
    expect(Value.Check(WaitSubagentsInputSchema, args)).toBe(true)
    expect(Value.Check(WaitSubagentsInputSchema, { ...(args as object), timeoutMs: 30_001 })).toBe(false)
  })

  it("emits the final response only for the exact durable wait and current typed result", () => {
    const initial = { waitId: "durable-wait-1", status: "waiting", taskIds: [taskId] }
    expect(fixture.ownerBuildV3FreshChildFinal(input, taskId, initial, readyWait())).toEqual({
      schemaVersion: "agent-harness.v2.final", response: "Current Platform Engineer role at Synthetic Probe was assessed.",
    })
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, initial, { ...readyWait(), waitId: "other-wait" }))
      .toThrow("owner_build_fresh_child_wait_invalid")
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, initial, readyWait({
      structuredResult: { schemaVersion: "agent-harness.v2.subagent.result", role: "analyst", status: "completed",
        summary: "foreign", findings: [{ jobId: "foreign-job", score: 8, evidenceIds: ["read:job:" + jobId] }],
        evidence: [{ id: "read:job:" + jobId, kind: "job", ref: jobId, source: "greenhouse" }] },
    }))).toThrow("owner_build_fresh_child_result_unproved")
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, initial, {
      ...readyWait(), targetTaskIds: undefined, taskIds: [taskId],
    })).toThrow("owner_build_fresh_child_result_unproved")
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, initial, {
      ...readyWait(), tasks: [{ taskId: "other-task", status: "completed", role: "analyst", result: {} }],
    })).toThrow("owner_build_fresh_child_result_unproved")
  })
})
