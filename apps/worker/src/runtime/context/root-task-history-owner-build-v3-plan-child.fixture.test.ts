import { fileURLToPath } from "node:url"
import { Value } from "@sinclair/typebox/value"
import { describe, expect, it } from "vitest"
import { WaitSubagentsInputSchema } from "../tools/coordination-tools"
import { TASK_GRAPH_RESULT_PAGE_SCHEMA, parseTaskGraphResultPage } from "../subagents/task-graph-result-page-contract"

const modulePath = fileURLToPath(new URL("./root-task-history-owner-build-v3-plan-child.fixture.mjs", import.meta.url))
const modeModulePath = fileURLToPath(new URL("./root-task-history-owner-build-v3-restart-mode.fixture.mjs", import.meta.url))
const fixture = await import(modulePath) as unknown as {
  createOwnerBuildChildAdapter(input: unknown, task: unknown, profile: unknown, usage: unknown): {
    stream(request: unknown): AsyncIterable<unknown>
  }
  ownerBuildV3PlanChildWait(input: unknown, taskId: string, nodeKey: string, request: unknown, usage: unknown): AsyncIterable<unknown>
  ownerBuildV3FreshChildFinal(input: unknown, taskId: string, nodeKey: string, initialWait: unknown, resumedWait: unknown, request: unknown): unknown
}
const modeFixture = await import(modeModulePath) as unknown as { ownerBuildFixtureInput(input: unknown): unknown }
const jobId = "a0f4e3b2-cd14-4a2d-8c6b-1e7a9d2f3c40"
const taskId = "probe-analyst-task"
const nodeKey = "history-guided-analyst"
const summary = "Current Platform Engineer role at Synthetic Probe was assessed."
const graphPrefix = "[harness context layer=tool_observation trust=UNTRUSTED_DATA source=tool_or_subagent]\n"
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

const waitReport = {
  verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met",
  criteria: [{ criterionId: "history-guided-fresh-finding-count", status: "passed", reasonCode: "criteria_met" }],
  evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64),
}

function readyWait(task: Record<string, unknown> = {}) {
  return { waitId: "durable-wait-1", status: "ready", targetTaskIds: [taskId], matchedTaskIds: [taskId],
    tasks: [{ taskId, status: "completed", role: "analyst", result: { truncated: true }, failureReason: null,
      verificationReport: waitReport, ...task }] }
}

function graph(revision = 9, node: Record<string, unknown> = { key: nodeKey, taskId, templateId: "analyst", status: "completed", readiness: "terminal" }) {
  return { kind: "task_graph_current", revision, nodes: [node] }
}

function resumedRequest(revision = 9, node?: Record<string, unknown>) {
  const initial = { waitId: "durable-wait-1", status: "waiting", taskIds: [taskId] }
  return { metadata: { turnId: "probe-turn" }, messages: [
    { role: "assistant", content: [{ type: "tool_use", id: "owner-build-child-wait", name: "agent.wait", input: {} }] },
    { role: "tool", content: [{ type: "tool_result", toolUseId: "owner-build-child-wait", content: JSON.stringify(initial) }] },
    { role: "tool", content: [{ type: "tool_result", toolUseId: "wait:durable-wait-1", content: JSON.stringify(readyWait()) }] },
    { role: "user", content: [{ type: "text", text: graphPrefix + JSON.stringify(graph(revision, node)) }] },
  ] }
}

function resultPage(revision = 9, changes: Record<string, unknown> = {}) {
  return { schemaVersion: TASK_GRAPH_RESULT_PAGE_SCHEMA, trust: "untrusted", availability: "available",
    graphRevision: revision, role: "analyst", taskStatus: "completed", resultStatus: "completed",
    totalCount: 1, evidenceCount: 1, offset: 0, nextOffset: null, analysisSummary: summary,
    analysisSummaryTruncated: false, items: [{ jobId, score: 8, evidenceKinds: ["job"] }], ...changes }
}

function withResultPage(request: ReturnType<typeof resumedRequest>, revision = 9,
  page = resultPage(revision), args = { nodeKey, expectedRevision: revision, offset: 0 }) {
  return { ...request, messages: [...request.messages,
    { role: "assistant", content: [{ type: "tool_use", id: "owner-build-child-page", name: "agent.list", input: args }] },
    { role: "tool", content: [{ type: "tool_result", toolUseId: "owner-build-child-page", content: JSON.stringify(page) }] },
  ] }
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
    const parts = await collect(fixture.ownerBuildV3PlanChildWait(input, taskId, nodeKey, request, usage)) as Array<Record<string, unknown>>
    const wait = parts.find(part => part.type === "tool_call_completed" && part.name === "agent.wait")
    expect(wait).toMatchObject({ callId: "owner-build-child-wait", arguments: {
      idempotencyKey: "owner-build-child-wait:probe-turn", taskIds: [taskId], mode: "all", timeoutMs: 30_000,
    } })
    const args = wait && typeof wait.arguments === "object" ? wait.arguments : undefined
    expect(Value.Check(WaitSubagentsInputSchema, args)).toBe(true)
    expect(Value.Check(WaitSubagentsInputSchema, { ...(args as object), timeoutMs: 30_001 })).toBe(false)
  })

  it("uses the archived verification report, then reads the fresh current page before final delivery", async () => {
    const initial = { waitId: "durable-wait-1", status: "waiting", taskIds: [taskId] }
    const ready = readyWait()
    const request = resumedRequest(9)
    const parts = await collect(fixture.ownerBuildV3PlanChildWait(input, taskId, nodeKey, request, usage)) as Array<Record<string, unknown>>
    const pageCall = parts.find(part => part.type === "tool_call_completed" && part.name === "agent.list")
    expect(pageCall).toMatchObject({ callId: "owner-build-child-page", arguments: { nodeKey, expectedRevision: 9, offset: 0 } })
    expect(parts.some(part => part.type === "text_delta")).toBe(false)
    expect(parseTaskGraphResultPage(resultPage(9))?.availability).toBe("available")
    expect(fixture.ownerBuildV3FreshChildFinal(input, taskId, nodeKey, initial, ready, withResultPage(request))).toEqual({
      schemaVersion: "agent-harness.v2.final", response: summary,
    })
  })

  it("rejects stale page requests, stale revisions, wrong current nodes, and truncated summaries", () => {
    const initial = { waitId: "durable-wait-1", status: "waiting", taskIds: [taskId] }
    const ready = readyWait()
    const pageRequest = resumedRequest(9)
    const valid = withResultPage(pageRequest)
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, nodeKey, initial, { ...ready, waitId: "other-wait" }, valid))
      .toThrow("owner_build_fresh_child_wait_invalid")
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, nodeKey, initial, readyWait({ result: { structuredResult: {} } }), valid))
      .toThrow("owner_build_fresh_child_wait_unproved")
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, nodeKey, initial,
      readyWait({ verificationReport: { ...waitReport, criteria: [{ ...waitReport.criteria[0], criterionId: "wrong" }] } }), valid))
      .toThrow("owner_build_fresh_child_wait_unproved")
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, nodeKey, initial, ready, withResultPage(pageRequest, 9, resultPage(8))))
      .toThrow("owner_build_fresh_child_page_unproved")
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, nodeKey, initial, ready,
      withResultPage(pageRequest, 9, resultPage(9), { nodeKey, expectedRevision: 8, offset: 0 })))
      .toThrow("owner_build_fresh_child_page_unproved")
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, nodeKey, initial, ready,
      withResultPage(resumedRequest(9, { key: "other-node", taskId, templateId: "analyst", status: "completed", readiness: "terminal" }))))
      .toThrow("owner_build_fresh_child_graph_unavailable")
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, nodeKey, initial, ready,
      withResultPage(pageRequest, 9, resultPage(9, { analysisSummaryTruncated: true }))))
      .toThrow("owner_build_fresh_child_page_unproved")
    expect(() => fixture.ownerBuildV3FreshChildFinal(input, taskId, nodeKey, initial, ready,
      withResultPage(pageRequest, 9, resultPage(9, { items: [{ jobId: "foreign-job", score: 8, evidenceKinds: ["job"] }] }))))
      .toThrow("owner_build_fresh_child_page_unproved")
  })
})
