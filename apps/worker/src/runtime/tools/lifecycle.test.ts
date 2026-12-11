import { createHash } from "node:crypto"
import { schemaVersion, ToolCallItemSchema, ToolResultItemSchema, validate } from "@jobcopilot/agent-protocol"
import { canonicalJson } from "@jobcopilot/shared"
import { Type } from "@sinclair/typebox"
import { describe, expect, it, vi } from "vitest"

import type { ExecutionOwner } from "../execution-owner.js"
import { InMemoryToolLifecycleSink, ToolLifecycle, type LifecycleCall } from "./lifecycle.js"
import { createToolResultReferenceRepository } from "./tool-result-reference-repo.js"
import { redactJobReadOutput } from "./job-read-output-redaction.js"
import { consumeScoutJobSourceProof, jobSourceMaterialDigest } from "./job-source-proof.js"
import { prepareScoutResultsOutput } from "./scout-results-output-redaction.js"
import { InMemoryToolResultReferenceStore, prepareLifecycleValue, prepareSponsorshipReviewReceipt } from "./redaction.js"
import { markScoutDelegateOutput } from "./scout-delegate-output-redaction.js"
import { createToolResultsReadTool } from "./tool-results-read-tool.js"
import { ToolRegistry } from "./registry.js"
import { ToolRouter } from "./router.js"
import type { RuntimeToolDefinition, ToolExecutionContext } from "./types.js"
import type { ToolResultChunk, ToolResultReferenceRepository } from "./tool-result-reference-types.js"
import { nativeCoordinationOutput } from "./task-graph-coordination-bridge.js"
import type { TaskGraphNativeCommandReceipt } from "../subagents/task-graph-command-port.js"
import { TASK_GRAPH_RESULT_PAGE_SCHEMA } from "../subagents/task-graph-result-page-contract.js"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { SCHEDULED_APPLICATION_PREPARE_OUTPUT_SCHEMA } from "./scheduled-application-prepare.js"

const call: LifecycleCall = { id: "call-1", toolName: "jobs.search", toolVersion: "1", sessionId: "session-1", turnId: "turn-1", stepId: "step-1" }
const ordinaryCall: LifecycleCall = { ...call, toolName: "notes.read" }
const planCall: LifecycleCall = { ...call, toolName: "agent.plan" }
const tailorCall: LifecycleCall = { ...call, toolName: "agent.tailor" }
const numericDelegateTaskId = "subagent-00000000-0000-4000-8000-000000000002"
const scoutDelegateCall: LifecycleCall = { ...call, id: "delegate-call", toolName: "scout.delegate", taskId: "parent-1", rootTaskId: "root-1" }
const retirementCall: LifecycleCall = { ...call, toolName: "agent.retire_superseded_scout", taskId: "root-1", rootTaskId: "root-1" }
const prepareTaskId = "subagent-abcdefab-cdef-4abc-8def-abcdefabcdef"
const scheduledPrepareSummary = {
  schemaVersion: ROLE_RESULT_SCHEMA, role: "prepare", status: "completed", taskId: prepareTaskId, attemptCount: 2,
  snapshotDigest: `sha256:${"a".repeat(64)}`, checkpointDigest: "b".repeat(64),
  jobs: [{ jobId: "c123456789012345678901234", status: "prepared" }],
  materials: [{ jobId: "c123456789012345678901234", kind: "resume", artifactRef: {
    artifactId: `scheduled-draft:${"a".repeat(64)}`, version: 1, contentHash: `sha256:${"c".repeat(64)}`, sourceDigest: `sha256:${"d".repeat(64)}`,
  } }],
}
function maxScheduledPrepareSummary() {
  const jobs = Array.from({ length: 50 }, (_, index) => ({
    jobId: `c${"a".repeat(22)}${String.fromCharCode(97 + Math.floor(index / 26), 97 + index % 26)}`, status: "prepared" as const,
  }))
  const materials = Array.from({ length: 100 }, (_, index) => ({
    jobId: jobs[Math.floor(index / 2)]!.jobId,
    kind: index % 2 === 0 ? "resume" as const : "cover_letter" as const,
    artifactRef: { artifactId: `scheduled-draft:${String(index).padStart(3, "0")}${"a".repeat(61)}`, version: 1,
      contentHash: `sha256:${"c".repeat(64)}`, sourceDigest: `sha256:${"d".repeat(64)}` },
  }))
  return { ...scheduledPrepareSummary, jobs, materials }
}
const numericUuidV4 = "00000000-0000-4000-8000-000000000000"
const numericUuidV1 = "00000000-0000-1000-8000-000000000000"
const phoneLikeId = "+353 87 123 4567"
const prefixedFixtureId = `p3-discovery-failure-job-${numericUuidV4}`
const cuidJobId = "c123456789012345678901234"
function discoverJob(description: string) {
  return {
    id: cuidJobId, title: "Engineer", company: "Example", location: "Dublin", url: "https://jobs.example/1",
    description, fullDescription: description, salary: null, logo: null, source: "greenhouse", evidenceRefs: ["evidence-source-1"],
  }
}
function discoverEvidence() {
  return {
    evidenceId: "evidence-source-1", jobId: cuidJobId, kind: "source", source: "greenhouse",
    url: "https://jobs.example/1", summary: "Source listing",
  }
}
function discoverUsage(toolCallId: string) {
  return {
    ledgerKey: "ledger-discover", toolName: "jobs.discover", toolVersion: "1", toolCallId,
    sessionId: "session-1", turnId: "turn-1", stepId: "step-1", requests: 1,
    jobsProcessed: 1, jobsSucceeded: 1, jobsFailed: 0, providerFailures: 0, aiCalls: 0,
    providers: ["greenhouse"], estimatedCostUsd: 0, durationMs: 1,
  }
}
const planReceipt = {
  status: "accepted",
  revision: 1,
  nodes: [
    { key: "source / résumé:💼", taskId: "subagent-12345678-1234-4abc-8def-123456789012", status: "queued" },
    { key: "dependent-b", taskId: "subagent-87654321-4321-4abc-8def-210987654321", status: "waiting" },
  ],
  readyTaskIds: ["subagent-12345678-1234-4abc-8def-123456789012"],
} as const
const spawnTurnId = "c123456789012345678901234"
const spawnRootTaskId = `root-${spawnTurnId}`
const spawnTaskId = "subagent-0e34de21-c5e7-4db7-8e75-904732813337"
const spawnCall: LifecycleCall = {
  ...call, id: "call-spawn", toolName: "agent.spawn", turnId: spawnTurnId,
  taskId: spawnRootTaskId, rootTaskId: spawnRootTaskId,
}
const spawnReceipt = {
  taskId: spawnTaskId, rootTaskId: spawnRootTaskId, parentTaskId: spawnRootTaskId,
  path: `/${spawnRootTaskId}/${spawnTaskId}`, depth: 1, status: "queued", replay: false,
} as const
const nativeCoordinationCommandReceipt: TaskGraphNativeCommandReceipt = {
  status: "accepted", replay: false, operationId: "native-operation-1", requestFingerprint: "a".repeat(64),
  graphRevision: 2, nodeKey: "native-node-1", dispatchDisposition: "pending",
  child: { taskId: spawnTaskId, rootTaskId: spawnRootTaskId, parentTaskId: spawnRootTaskId, path: `/${spawnRootTaskId}/${spawnTaskId}`, depth: 1, role: "scout", taskType: "research", status: "queued" },
}
const nativeSpawnOutput = nativeCoordinationOutput("spawn", spawnRootTaskId, nativeCoordinationCommandReceipt)
const followupTaskId = "subagent-87654321-4321-4abc-8def-210987654321"
const nativeFollowupOutput = {
  ...nativeCoordinationOutput("followup", spawnRootTaskId, {
    ...nativeCoordinationCommandReceipt,
    operationId: "native-followup-1",
    child: { ...nativeCoordinationCommandReceipt.child, taskId: followupTaskId, path: `/${spawnRootTaskId}/${followupTaskId}` },
  }),
  sourceTaskId: spawnTaskId,
}
const durableWaitReceipt = {
  waitId: "wait-12345678-1234-4234-9234-123456789012",
  status: "ready",
  taskIds: [spawnTaskId],
  deadlineAt: "2026-09-29T12:00:00.000Z",
  matchedTaskIds: [spawnTaskId],
  tasks: [{
    taskId: spawnTaskId,
    status: "completed",
    role: "scout",
    result: {
      summary: "Contact candidate@example.com at 202-555-0199",
      privateData: { content: "private resume notes" },
      taskId: spawnTaskId,
    },
    failureReason: null,
  }],
  aggregate: { jobIds: [spawnTaskId] },
}
const owner: ExecutionOwner = {
  kind: "turn", taskId: "root-1", lease: {
    turnId: "turn-1", sessionId: "session-1", ownerId: "worker-1", userId: "user-1", leaseVersion: 1,
    leaseStartedAt: new Date("2026-08-31T11:59:00.000Z"), leaseExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
  },
}
const scoutOwner = { kind: "task", lease: { id: "scout-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
  role: "scout", taskType: "job_discovery", status: "running", interruptRequestedAt: null, leaseOwner: "worker-1", ownerId: "worker-1",
  attemptCount: 1, signal: new AbortController().signal } } as unknown as ExecutionOwner
const verifiedReadRef = "tool-result-00000000-0000-4000-8000-000000000000"

async function verifiedReadOutput(toolCallId: string) {
  const rawValue = {
    jobs: [{ id: numericUuidV4, description: "Contact candidate@example.com at 202-555-0199" }],
    page: 1,
    hasMore: false,
  }
  const sanitizedJson = redactJobReadOutput("jobs.search", rawValue)
  const encoded = canonicalJson(sanitizedJson)
  const stored = {
    id: verifiedReadRef,
    userId: "user-1",
    sessionId: "session-1",
    turnId: "turn-1",
    stepId: "source-step",
    taskId: "root-1",
    toolCallId: "source-call",
    sanitizedJson,
    sha256: createHash("sha256").update(encoded, "utf8").digest("hex"),
    byteCount: Buffer.byteLength(encoded, "utf8"),
    createdAt: new Date("2026-09-08T03:00:00.000Z"),
    updatedAt: new Date("2026-09-08T03:00:00.000Z"),
  }
  const client = {
    async query<T = unknown>(query: string) {
      const rows = query.includes('FROM "sub_agent_tasks" root')
        ? [{ id: "root-1" }]
        : query.includes("SELECT ref.*")
          ? [stored]
          : query.includes('FROM "agent_items" AS item')
            ? [{ toolName: "jobs.search", taskAttemptCount: 1, role: "orchestrator", taskType: "root", ownerKind: "turn" }]
            : []
      return { rows: rows as T[], rowCount: rows.length }
    },
    release: () => undefined,
  }
  const repository = createToolResultReferenceRepository({ connect: async () => client } as never)
  const tool = createToolResultsReadTool(repository, () => owner)
  const context: ToolExecutionContext = {
    scope: { userId: "user-1" },
    sessionId: "session-1",
    turnId: "turn-1",
    stepId: "read-step",
    taskId: "root-1",
    toolCallId,
    signal: new AbortController().signal,
    capabilities: ["read"],
    reportProgress: async () => undefined,
  }
  return tool.execute(context, { referenceId: verifiedReadRef })
}

function durableLifecyclePool(sourceCallId: string) {
  let stored: Record<string, unknown> | undefined
  const client = {
    async query<T = unknown>(query: string, values: readonly unknown[] = []) {
      let rows: unknown[] = []
      if (query.includes('FROM "agent_sessions"')) rows = [{ id: "session-1" }]
      else if (query.includes('FROM "agent_steps"')) rows = [{ id: values[0] }]
      else if (query.includes('FROM "sub_agent_tasks" root')) rows = [{ id: "root-1" }]
      else if (query.includes('FROM "agent_items" AS item')) {
        if (values[4] === sourceCallId) rows = [{ toolName: "jobs.search", taskAttemptCount: 1, role: "orchestrator", taskType: "root", ownerKind: "turn" }]
      } else if (query.includes('INSERT INTO "agent_tool_result_references"')) {
        stored = {
          id: values[0], userId: values[1], sessionId: values[2], turnId: values[3], stepId: values[4],
          taskId: values[5], toolCallId: values[6], sanitizedJson: JSON.parse(String(values[7])),
          sha256: values[8], byteCount: values[9], createdAt: values[10], updatedAt: values[10],
        }
      } else if (query.includes('WHERE "stepId" = $1')) {
        if (stored && stored.stepId === values[0] && stored.toolCallId === values[1]) rows = [stored]
      } else if (query.includes("SELECT ref.*")) {
        if (stored && stored.id === values[0] && stored.userId === values[1] && stored.sessionId === values[2]) rows = [stored]
      }
      return { rows: rows as T[], rowCount: rows.length }
    },
    release: () => undefined,
  }
  return { connect: async () => client }
}

describe("ToolLifecycle", () => {
  it("returns and records only verified nested Scout candidate Job IDs", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const scoutResultsCall: LifecycleCall = { ...call, toolName: "scout.results", taskId: "parent-1", rootTaskId: "root-1" }
    const raw = { availability: "available", children: [{ taskId: "child-1", status: "completed",
      candidates: [{ jobId: numericUuidV4, source: "greenhouse" }] }] }
    const expected = prepareScoutResultsOutput(raw)
    const returned = await lifecycle.completed(scoutResultsCall, raw)
    expect(expected).not.toBeNull()
    expect(returned).toEqual(expected)
    expect(returned).toMatchObject({ children: [{ candidates: [{ jobId: numericUuidV4 }] }] })
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output: returned })
    expect(sink.events[0]?.payload.output).toEqual(returned)
  })

  it("keeps malformed Scout results on generic redaction", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const scoutResultsCall: LifecycleCall = { ...call, toolName: "scout.results", taskId: "parent-1", rootTaskId: "root-1" }
    const raw = { availability: "available", children: [{ taskId: "child-1", status: "completed",
      candidates: [{ jobId: numericUuidV4, source: "greenhouse" }] }], unverified: numericUuidV4 }
    expect(prepareScoutResultsOutput(raw)).toBeNull()
    const returned = await lifecycle.completed(scoutResultsCall, raw)
    expect(returned).toEqual(prepareLifecycleValue(raw).safe)
    expect(returned).toMatchObject({ children: [{ candidates: [{ jobId: "[REDACTED_PHONE]" }] }] })
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output: returned })
    expect(sink.events[0]?.payload.output).toEqual(returned)
  })

  it("returns and persists only an invocation-proven Scout delegate child ID", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const output = { taskId: numericDelegateTaskId, status: "queued" as const }
    expect(markScoutDelegateOutput(output, { sessionId: scoutDelegateCall.sessionId, turnId: scoutDelegateCall.turnId,
      rootTaskId: scoutDelegateCall.rootTaskId!, parentTaskId: scoutDelegateCall.taskId!, stepId: scoutDelegateCall.stepId,
      toolCallId: scoutDelegateCall.id }, numericDelegateTaskId, "queued")).toBe(true)

    const returned = await lifecycle.completed(scoutDelegateCall, output)
    expect(returned).toEqual(output)
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output })
    expect(sink.events[0]?.payload.output).toEqual(output)
  })

  it("keeps unmarked Scout delegate IDs on generic redaction", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const raw = { taskId: numericDelegateTaskId, status: "queued" }
    const returned = await lifecycle.completed(scoutDelegateCall, raw)
    expect(returned).toEqual(prepareLifecycleValue(raw).safe)
    expect(returned).not.toEqual(raw)
  })
  it("keeps unmarked retirement IDs on generic redaction", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const raw = { taskId: numericDelegateTaskId, status: "interrupt_requested", attempt: 2 }
    const returned = await lifecycle.completed(retirementCall, raw)
    expect(returned).toEqual(prepareLifecycleValue(raw).safe)
    expect(returned).toMatchObject({ taskId: "subagent-[REDACTED_PHONE]", status: "interrupt_requested", attempt: 2 })
    expect(sink.events[0]?.payload.output).toEqual(returned)
  })

  it("emits replayable started, progress, and result Items without raw sensitive data", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink, references: new InMemoryToolResultReferenceStore(), now: () => "2026-08-31T12:00:00.000Z" })
    await lifecycle.started(call, { query: "Berlin", password: "secret" })
    await lifecycle.progress(call, { stage: "fetching", token: "private" })
    const output = await lifecycle.completed(call, {
      jobs: [{
        id: numericUuidV4,
        description: "Contact candidate@example.com at 202-555-0199",
        privateValue: "candidate work authorization details",
        notes: `Call ${phoneLikeId} to discuss`,
        metadata: { id: numericUuidV4 },
      }],
      page: 1,
      hasMore: false,
      id: numericUuidV4,
    })

    expect(output).toEqual({
      jobs: [{
        id: numericUuidV4,
        description: "Contact [REDACTED_EMAIL] at [REDACTED_PHONE]",
        privateValue: "[REDACTED]",
        notes: "Call [REDACTED_PHONE] to discuss",
        metadata: { id: "[REDACTED_PHONE]" },
      }],
      page: 1,
      hasMore: false,
      id: "[REDACTED_PHONE]",
    })
    expect(sink.events[2]?.item).toMatchObject({ type: "tool_result", output })
    expect(sink.events[2]?.payload.output).toEqual(output)
    expect(sink.replay().map((event) => event.phase)).toEqual(["started", "progress", "completed"])
    expect(validate(ToolCallItemSchema, sink.events[0].item)).toBe(true)
    expect(validate(ToolCallItemSchema, sink.events[1].item)).toBe(true)
    expect(validate(ToolResultItemSchema, sink.events[2].item)).toBe(true)
    expect(JSON.stringify(sink.events)).not.toContain("secret")
    expect(JSON.stringify(sink.events)).not.toContain("candidate work authorization details")
    expect(sink.events[1].item).toMatchObject({ type: "tool_call", input: { query: "Berlin", password: "[REDACTED]" } })
  })

  it("preserves only jobs.get job.id and redacts other matching ID fields", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const output = await lifecycle.completed({ ...call, toolName: "jobs.get" }, {
      job: {
        id: cuidJobId,
        description: "Email recruiter@example.com for details",
        privateValue: "candidate work authorization details",
        metadata: { id: numericUuidV4 },
      },
      nested: { id: numericUuidV4 },
      id: phoneLikeId,
    })

    expect(output).toEqual({
      job: {
        id: cuidJobId,
        description: "Email [REDACTED_EMAIL] for details",
        privateValue: "[REDACTED]",
        metadata: { id: "[REDACTED_PHONE]" },
      },
      nested: { id: "[REDACTED_PHONE]" },
      id: "[REDACTED_PHONE]",
    })
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output })
    expect(sink.events[0]?.payload.output).toEqual(output)
  })

  it("keeps the exact Scout jobs.get digest private for inline and archived results", async () => {
    const sourceCall: LifecycleCall = { ...call, id: "scout-job-read", toolName: "jobs.get", actorRole: "subagent",
      scope: { userId: "user-1" }, taskId: "scout-1", rootTaskId: "root-1" }
    const raw = { job: { id: cuidJobId, company: "Example", role: "Engineer", location: "Dublin", status: "saved", score: 5,
      url: "https://jobs.example/1", source: "greenhouse", salary: null, description: "Contact recruiter@example.com",
      keywords: "typescript" } }
    const inlineSink = new InMemoryToolLifecycleSink(), inlineLifecycle = new ToolLifecycle({ sink: inlineSink, resolveOwner: () => scoutOwner })
    await inlineLifecycle.started(sourceCall, { jobId: cuidJobId })
    const inline = await inlineLifecycle.completed(sourceCall, raw)
    expect(inline).toEqual(redactJobReadOutput("jobs.get", raw))
    expect(consumeScoutJobSourceProof(inline, { ...sourceCall, ownerId: "worker-1", attemptCount: 1 })).toEqual({
      schemaVersion: "agent-harness.v2.scout-job-source-proof.v1", jobId: cuidJobId,
      materialDigest: jobSourceMaterialDigest(raw.job),
    })
    expect(JSON.stringify(inlineSink.events)).not.toContain("materialDigest")
    expect(JSON.stringify(inlineSink.events)).not.toContain("recruiter@example.com")

    const archivedCall = { ...sourceCall, id: "scout-job-read-archived" }
    const put = vi.fn(async (_owner: ExecutionOwner, input: { stepId: string; toolCallId: string; value: unknown }) => ({
      id: "job-result-reference", userId: "user-1", sessionId: "session-1", turnId: "turn-1", stepId: input.stepId,
      taskId: "scout-1", toolCallId: input.toolCallId, sanitizedJson: input.value as never, sha256: "a".repeat(64),
      byteCount: 9_000, createdAt: new Date(), updatedAt: new Date(),
    }))
    const repository = { put, read: vi.fn() } as unknown as ToolResultReferenceRepository
    const archivedSink = new InMemoryToolLifecycleSink()
    const archivedLifecycle = new ToolLifecycle({ sink: archivedSink, durableResults: repository, resolveOwner: () => scoutOwner, maxEventBytes: 256 })
    await archivedLifecycle.started(archivedCall, { jobId: cuidJobId })
    const archived = await archivedLifecycle.completed(archivedCall, { job: { ...raw.job, description: "x".repeat(600) } })
    expect(archived).toMatchObject({ $ref: "job-result-reference" })
    expect(consumeScoutJobSourceProof(archived, { ...archivedCall, ownerId: "worker-1", attemptCount: 1 })?.jobId).toBe(cuidJobId)
    expect(archivedSink.events[1]?.payload.output).toEqual(archived)

    const failedCall = { ...sourceCall, id: "scout-job-read-failed" }
    await inlineLifecycle.started(failedCall, { jobId: cuidJobId })
    const failure = await inlineLifecycle.failed(failedCall, "failed", "source_read_failed", { kind: "safe_output", output: { error: "failed" } })
    expect(consumeScoutJobSourceProof(failure, { ...failedCall, ownerId: "worker-1", attemptCount: 1 })).toBeNull()
  })

  it("preserves canonical jobs.discover job and evidence references in lifecycle events", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const callId = "call-discover"
    const output = await lifecycle.completed({ ...call, id: callId, toolName: "jobs.discover" }, {
      jobs: [discoverJob("Contact " + phoneLikeId)], evidence: [discoverEvidence()],
      nextCursor: null, usage: discoverUsage(callId),
    })

    expect(output).toMatchObject({
      jobs: [{ id: cuidJobId, description: "Contact [REDACTED_PHONE]", evidenceRefs: ["evidence-source-1"] }],
      evidence: [{ jobId: cuidJobId, source: "greenhouse" }],
      usage: {
        toolName: "jobs.discover", toolVersion: "1", requests: 1, jobsProcessed: 1,
        jobsSucceeded: 1, jobsFailed: 0, providerFailures: 0, aiCalls: 0,
        providers: ["greenhouse"], estimatedCostUsd: 0, durationMs: 1,
      },
    })
    for (const key of ["ledgerKey", "toolCallId", "sessionId", "turnId", "stepId"]) {
      expect(output).not.toHaveProperty(`usage.${key}`)
      expect(sink.events[0]?.payload.output).not.toHaveProperty(`usage.${key}`)
    }
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output })
    expect(sink.events[0]?.payload.output).toEqual(output)
  })

  it.each([
    { toolName: "jobs.search", output: { jobs: [{ id: phoneLikeId }], page: 1, hasMore: false } },
    { toolName: "jobs.get", output: { job: { id: numericUuidV1 } } },
    { toolName: "jobs.get", output: { job: { id: prefixedFixtureId } } },
  ] as const)("fails closed for invalid $toolName job IDs", async ({ toolName, output }) => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const safeOutput = await lifecycle.completed({ ...call, id: `call-${toolName}-invalid`, toolName }, output)

    expect(safeOutput).toBe("[REDACTED]")
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output: safeOutput })
    expect(sink.events[0]?.payload.output).toEqual(safeOutput)
  })

  it("uses ordinary shared redaction for the same fields under an unrelated tool", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const output = await lifecycle.completed(ordinaryCall, {
      jobs: [{
        id: numericUuidV4,
        description: "Contact candidate@example.com at 202-555-0199",
        privateValue: "candidate work authorization details",
        notes: `Call ${phoneLikeId} to discuss`,
        metadata: { id: numericUuidV4 },
      }],
      page: 1,
      hasMore: false,
      id: numericUuidV4,
    })

    expect(output).toEqual({
      jobs: [{
        id: "[REDACTED_PHONE]",
        description: "Contact [REDACTED_EMAIL] at [REDACTED_PHONE]",
        privateValue: "[REDACTED]",
        notes: "Call [REDACTED_PHONE] to discuss",
        metadata: { id: "[REDACTED_PHONE]" },
      }],
      page: 1,
      hasMore: false,
      id: "[REDACTED_PHONE]",
    })
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output })
    expect(sink.events[0]?.payload.output).toEqual(output)
  })

  it("stores canonical jobs.discover IDs in durable references after lifecycle redaction", async () => {
    const put = vi.fn(async (_owner: ExecutionOwner, input: { stepId: string; toolCallId: string; value: unknown }) => ({
      id: "tool-result-discover", userId: "user-1", sessionId: "session-1", turnId: "turn-1", stepId: input.stepId,
      taskId: "root-1", toolCallId: input.toolCallId, sanitizedJson: input.value as never, sha256: "a".repeat(64),
      byteCount: 9_000, createdAt: new Date(), updatedAt: new Date(),
    }))
    const repository = { put, read: vi.fn() } as unknown as ToolResultReferenceRepository
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink, durableResults: repository, resolveOwner: () => owner, maxEventBytes: 256 })
    const longDescription = "x".repeat(600)
    const callId = "call-discover-durable"
    const result = await lifecycle.completed({ ...call, id: callId, toolName: "jobs.discover" }, {
      jobs: [discoverJob(longDescription)], evidence: [discoverEvidence()],
      nextCursor: null, usage: discoverUsage(callId),
    })

    expect(result).toMatchObject({ $ref: "tool-result-discover" })
    expect(put).toHaveBeenCalledTimes(1)
    expect(put.mock.calls[0]?.[1].value).toMatchObject({
      jobs: [{ id: cuidJobId, description: longDescription, evidenceRefs: ["evidence-source-1"] }],
      evidence: [{ jobId: cuidJobId }],
    })
    expect(sink.events[0]?.payload.output).toEqual(result)
  })

  it("publishes the raw validated discovery receipt after persistence even when the event uses a durable ref", async () => {
    const put = vi.fn(async (_owner: ExecutionOwner, input: { stepId: string; toolCallId: string; value: unknown }) => ({
      id: "tool-result-discovery-observed", userId: "user-1", sessionId: "session-1", turnId: "turn-1", stepId: input.stepId,
      taskId: "root-1", toolCallId: input.toolCallId, sanitizedJson: input.value as never, sha256: "c".repeat(64),
      byteCount: 9_000, createdAt: new Date(), updatedAt: new Date(),
    }))
    const repository = { put, read: vi.fn() } as unknown as ToolResultReferenceRepository
    const sink = new InMemoryToolLifecycleSink()
    const observed: Array<{ phase: string; output?: unknown; persistedEventCount: number }> = []
    const lifecycle = new ToolLifecycle({
      sink, durableResults: repository, resolveOwner: () => owner, maxEventBytes: 256,
      onDiscoveryAttemptLifecycleEvent: event => observed.push({ phase: event.phase, ...(event.phase === "started" ? {} : { output: event.output }), persistedEventCount: sink.events.length }),
    })
    const callId = "call-discover-observed-ref"
    const discoveryCall = { ...call, id: callId, toolName: "jobs.discover" }
    await lifecycle.started(discoveryCall, { targetRoles: ["Engineer"], targetLocations: [] })
    const rawOutput = {
      jobs: [discoverJob("x".repeat(600))], evidence: [discoverEvidence()], nextCursor: null, usage: discoverUsage(callId),
    }
    const result = await lifecycle.completed(discoveryCall, rawOutput)

    expect(result).toMatchObject({ $ref: "tool-result-discovery-observed" })
    expect(observed.map(value => value.phase)).toEqual(["started", "completed"])
    expect(observed.every(value => value.persistedEventCount > 0)).toBe(true)
    expect(observed[1]?.output).toBe(rawOutput)
    expect(sink.events.at(-1)?.payload.output).toEqual(result)
    expect(JSON.stringify(sink.events)).not.toContain("ledger-discover")
  })

  it("captures only the safe failure detail and cannot let observer errors alter persistence", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const observed: unknown[] = []
    const lifecycle = new ToolLifecycle({
      sink,
      maxEventBytes: 256,
      onDiscoveryAttemptLifecycleEvent: event => {
        observed.push(event)
        if (event.phase !== "started") throw new Error("observer failure")
      },
    })
    const failure = { message: "x".repeat(2_000), usage: discoverUsage(call.id) }
    await lifecycle.started({ ...call, toolName: "jobs.discover" }, {})
    await expect(lifecycle.failed({ ...call, toolName: "jobs.discover" }, "failed", "job_discovery_failed", { kind: "diagnostic", detail: failure })).resolves.toBeNull()
    expect(observed).toHaveLength(2)
    expect(observed[1]).toMatchObject({ output: failure })
    expect(sink.events.at(-1)?.phase).toBe("failed")
    expect(sink.events.at(-1)).toMatchObject({ item: { output: null }, payload: { failureKind: "diagnostic", output: null, errorCode: "job_discovery_failed", failureDetail: { $truncated: true } } })
    expect(JSON.stringify(sink.events)).not.toContain("ledger-discover")
  })

  it("uses the 6 KiB resume limit only for jobs.discover lifecycle output", async () => {
    const put = vi.fn(async (_owner: ExecutionOwner, input: { stepId: string; toolCallId: string; value: unknown }) => ({
      id: "tool-result-discover-boundary", userId: "user-1", sessionId: "session-1", turnId: "turn-1", stepId: input.stepId,
      taskId: "root-1", toolCallId: input.toolCallId, sanitizedJson: input.value as never, sha256: "b".repeat(64),
      byteCount: Buffer.byteLength(canonicalJson(input.value as never), "utf8"), createdAt: new Date(), updatedAt: new Date(),
    }))
    const repository = { put, read: vi.fn() } as unknown as ToolResultReferenceRepository
    const lifecycle = new ToolLifecycle({ sink: new InMemoryToolLifecycleSink(), durableResults: repository, resolveOwner: () => owner })
    const callId = "call-discover-at-limit"
    const discoveryOutput = (toolCallId: string, description: string) => ({
      jobs: [{ ...discoverJob(description), title: "EngineerX" }], evidence: [discoverEvidence()],
      nextCursor: null, usage: discoverUsage(toolCallId),
    })
    const emptyDescription = discoveryOutput(callId, "")
    const baseBytes = Buffer.byteLength(canonicalJson(redactJobReadOutput("jobs.discover", emptyDescription)), "utf8")
    const exactDescriptionLength = (6 * 1024 - baseBytes) / 2
    expect(Number.isInteger(exactDescriptionLength)).toBe(true)
    const atLimit = discoveryOutput(callId, "x".repeat(exactDescriptionLength))
    expect(Buffer.byteLength(canonicalJson(redactJobReadOutput("jobs.discover", atLimit)), "utf8")).toBe(6 * 1024)

    const inline = await lifecycle.completed({ ...call, id: callId, toolName: "jobs.discover" }, atLimit)
    expect(inline).toEqual(redactJobReadOutput("jobs.discover", atLimit))
    expect(put).not.toHaveBeenCalled()

    const overLimit = discoveryOutput("call-discover-over-limit", "x".repeat(exactDescriptionLength + 1))
    const durable = await lifecycle.completed({ ...call, id: "call-discover-over-limit", toolName: "jobs.discover" }, overLimit)
    expect(durable).toMatchObject({ $ref: "tool-result-discover-boundary" })
    expect(put).toHaveBeenCalledTimes(1)

    const searchOutput = {
      jobs: [{ id: cuidJobId, description: "x".repeat(7_000) }], page: 1, hasMore: false,
    }
    const searchBytes = Buffer.byteLength(canonicalJson(redactJobReadOutput("jobs.search", searchOutput)), "utf8")
    expect(searchBytes).toBeGreaterThan(6 * 1024)
    expect(searchBytes).toBeLessThan(8 * 1024)
    await expect(lifecycle.completed({ ...call, id: "call-search-under-eight-kib", toolName: "jobs.search" }, searchOutput))
      .resolves.toEqual(redactJobReadOutput("jobs.search", searchOutput))
    expect(put).toHaveBeenCalledTimes(1)
  })

  it("keeps jobs.discover IDs redacted under every non-job tool", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const output = await lifecycle.completed(ordinaryCall, {
      jobs: [{ id: numericUuidV4, metadata: { id: numericUuidV4 } }],
      evidence: [{ evidenceId: "evidence-source-1", jobId: numericUuidV4 }],
      nextCursor: null, usage: { requests: 1 },
    })

    expect(output).toEqual({
      jobs: [{ id: "[REDACTED_PHONE]", metadata: { id: "[REDACTED_PHONE]" } }],
      evidence: [{ evidenceId: "evidence-source-1", jobId: "[REDACTED_PHONE]" }],
      nextCursor: null, usage: { requests: 1 },
    })
    expect(sink.events[0]?.payload.output).toEqual(output)
  })

  it("preserves a repo-verified tool result ref and sanitized chunk through lifecycle completion", async () => {
    const toolCallId = "call-read-verified"
    const readOutput = await verifiedReadOutput(toolCallId)
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink, resolveOwner: () => owner })
    const output = await lifecycle.completed({ ...call, id: toolCallId, toolName: "tool_results.read" }, readOutput)

    expect(output).toEqual(readOutput)
    expect(readOutput.ref).toBe(verifiedReadRef)
    expect(readOutput.chunk).toContain(numericUuidV4)
    expect(readOutput.chunk).not.toContain("candidate@example.com")
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output: readOutput })
    expect(sink.events[0]?.payload.output).toEqual(readOutput)
  })

  it("round-trips an oversized result through paginated ToolRouter read outputs", async () => {
    const sourceCallId = "source-search-call"
    const repository = createToolResultReferenceRepository(durableLifecyclePool(sourceCallId) as never)
    const sourceOutput = {
      jobs: [{
        id: numericUuidV4,
        description: `Software Engineer ${"X".repeat(10_000)}`,
        privateValue: "candidate@example.com",
      }],
      page: 1,
      hasMore: false,
    }
    const searchTool: RuntimeToolDefinition = {
      schemaVersion,
      name: "jobs.search",
      version: "1",
      description: "Read fixture jobs",
      capabilities: ["read"],
      inputSchema: Type.Object({ query: Type.String() }, { additionalProperties: false }),
      outputSchema: Type.Object({
        jobs: Type.Array(Type.Object({ id: Type.String(), description: Type.String(), privateValue: Type.String() }, { additionalProperties: false })),
        page: Type.Integer(),
        hasMore: Type.Boolean(),
      }, { additionalProperties: false }),
      risk: "read",
      domain: "jobs",
      idempotency: "read_only",
      timeoutMs: 10_000,
      requiredCapabilities: [],
      execute: async () => sourceOutput,
    }
    const readTool = createToolResultsReadTool(repository, () => owner) as RuntimeToolDefinition
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink, durableResults: repository, resolveOwner: () => owner })
    const router = new ToolRouter(new ToolRegistry([searchTool, readTool]), lifecycle)
    const context = {
      scope: { userId: "user-1" },
      sessionId: "session-1",
      turnId: "turn-1",
      stepId: "source-step",
      taskId: "root-1",
      capabilities: ["read"],
      signal: new AbortController().signal,
    }
    const source = await router.execute(context, {
      id: sourceCallId,
      toolName: "jobs.search",
      toolVersion: "1",
      input: { query: "Berlin" },
    })
    expect(source.status).toBe("completed")
    const reference = source.output as { $ref: string; sizeBytes: number; sha256: string }
    expect(reference.$ref).toMatch(/^tool-result-[0-9a-f-]{36}$/)

    const expectedSafe = redactJobReadOutput("jobs.search", sourceOutput)
    const encoded = canonicalJson(expectedSafe)
    expect(reference.sizeBytes).toBeGreaterThan(8 * 1024)
    expect(reference.sizeBytes).toBe(Buffer.byteLength(encoded, "utf8"))
    expect(reference.sha256).toBe(createHash("sha256").update(encoded, "utf8").digest("hex"))

    const chunks: string[] = []
    let cursor: string | undefined
    let reachedEof = false
    for (let index = 0; index < 10; index += 1) {
      const requestId = `read-page-${index}`
      const read = await router.execute({ ...context, stepId: `read-step-${index}` }, {
        id: requestId,
        toolName: "tool_results.read",
        toolVersion: "1",
        input: { referenceId: reference.$ref, ...(cursor === undefined ? {} : { cursor }) },
      })
      expect(read.status).toBe("completed")
      const chunk = read.output as ToolResultChunk
      expect(chunk).toMatchObject({ ref: reference.$ref, sha256: reference.sha256, byteCount: reference.sizeBytes })
      chunks.push(chunk.chunk)
      const event = sink.events.find(candidate => candidate.phase === "completed"
        && candidate.item.type === "tool_result" && candidate.item.toolCallId === requestId)
      expect(event?.item).toMatchObject({ type: "tool_result", output: chunk })
      expect(event?.payload.output).toEqual(chunk)
      if (chunk.nextCursor === null) {
        reachedEof = true
        break
      }
      cursor = chunk.nextCursor
    }

    const rebuilt = chunks.join("")
    expect(reachedEof).toBe(true)
    expect(chunks.length).toBeGreaterThan(1)
    expect(rebuilt).toBe(encoded)
    expect(Buffer.byteLength(rebuilt, "utf8")).toBe(reference.sizeBytes)
    expect(createHash("sha256").update(rebuilt, "utf8").digest("hex")).toBe(reference.sha256)
    expect(JSON.parse(rebuilt)).toEqual(expectedSafe)
  })

  it("uses generic redaction when a tool result read lacks matching provenance", async () => {
    const readOutput = await verifiedReadOutput("call-read-verified")
    const genericOutput = prepareLifecycleValue(readOutput).safe
    const otherOwner: ExecutionOwner = { ...owner, taskId: "root-other" }
    const cases = [
      { callId: "call-read-verified", output: readOutput },
      { callId: "call-read-verified", output: readOutput, owner: otherOwner },
      { callId: "call-read-other", output: readOutput, owner },
      { callId: "call-read-verified", output: { ...readOutput }, owner },
    ]

    for (const testCase of cases) {
      const sink = new InMemoryToolLifecycleSink()
      const lifecycle = new ToolLifecycle({
        sink,
        ...(testCase.owner ? { resolveOwner: () => testCase.owner } : {}),
      })
      const output = await lifecycle.completed({ ...call, id: testCase.callId, toolName: "tool_results.read" }, testCase.output)

      expect(output).toEqual(genericOutput)
      expect(sink.events[0]?.payload.output).toEqual(output)
    }
  })

  it("records cancellation as an interrupted result Item", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink, references: new InMemoryToolResultReferenceStore(), now: () => "2026-08-31T12:00:00.000Z" })
    await lifecycle.started(call, {})
    await lifecycle.failed(call, "cancelled", "cancelled", { kind: "diagnostic", detail: { reason: "stop" } })
    expect(sink.events.at(-1)).toMatchObject({ phase: "cancelled", item: { status: "interrupted", errorCode: "cancelled", output: null }, payload: { failureKind: "diagnostic", output: null, failureDetail: { reason: "stop" } } })
  })

  it("persists only oversized completed output with the actual call identity", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const put = vi.fn(async (_owner: ExecutionOwner, input: { stepId: string; toolCallId: string; value: unknown }) => ({
      id: "tool-result-durable", userId: "user-1", sessionId: "session-1", turnId: "turn-1", stepId: input.stepId,
      taskId: "root-1", toolCallId: input.toolCallId, sanitizedJson: input.value as never, sha256: "a".repeat(64),
      byteCount: 9_000, createdAt: new Date(), updatedAt: new Date(),
    }))
    const durableResults = { put, read: vi.fn() } as unknown as ToolResultReferenceRepository
    const lifecycle = new ToolLifecycle({
      sink, durableResults, resolveOwner: () => owner, maxEventBytes: 256,
      now: () => "2026-08-31T12:00:00.000Z",
    })

    await lifecycle.started(ordinaryCall, { query: "x".repeat(9_000) })
    await lifecycle.progress(ordinaryCall, { stage: "x".repeat(9_000) })
    const output = await lifecycle.completed(ordinaryCall, { result: "x".repeat(9_000), password: "secret" })

    expect(output).toEqual({ $ref: "tool-result-durable", sizeBytes: 9_000, sha256: "a".repeat(64) })
    expect(put).toHaveBeenCalledWith(owner, expect.objectContaining({ stepId: "step-1", toolCallId: "call-1" }))
    expect(sink.events[0]?.item).toMatchObject({ input: { $truncated: true } })
    expect(sink.events[1]?.payload).toMatchObject({ progress: { $truncated: true } })
    expect(JSON.stringify(sink.events)).not.toContain("secret")
  })

  it("fails closed when oversized output has no durable owner binding", async () => {
    const lifecycle = new ToolLifecycle({ sink: new InMemoryToolLifecycleSink(), maxEventBytes: 256 })
    await expect(lifecycle.completed(ordinaryCall, { result: "x".repeat(9_000) })).rejects.toMatchObject({
      code: "tool_result_storage_unavailable",
    })
  })

  it("fails closed above the 1 MiB storage bound", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const put = vi.fn()
    const durableResults = { put, read: vi.fn() } as unknown as ToolResultReferenceRepository
    const lifecycle = new ToolLifecycle({ sink, durableResults, resolveOwner: () => owner })

    await expect(lifecycle.completed(ordinaryCall, { result: "x".repeat(1024 * 1024) }))
      .rejects.toMatchObject({ code: "tool_result_too_large" })
    expect(put).not.toHaveBeenCalled()
    expect(sink.events).toHaveLength(0)
  })

  it("preserves bounded TaskGraph IDs and valid punctuation/Unicode keys in the receipt and lifecycle event", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    expect(prepareLifecycleValue(planReceipt).safe).not.toEqual(planReceipt)

    const output = await lifecycle.completed(planCall, planReceipt)

    expect(output).toEqual(planReceipt)
    expect(sink.events).toHaveLength(1)
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output: planReceipt })
    expect(sink.events[0]?.payload.output).toEqual(planReceipt)
  })

  it("uses the same strict bounded TaskGraph receipt projection for agent.tailor", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const output = await lifecycle.completed(tailorCall, planReceipt)
    expect(output).toEqual(planReceipt)
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output: planReceipt })
    await expect(new ToolLifecycle({ sink: new InMemoryToolLifecycleSink(), maxEventBytes: 256 }).completed(tailorCall, planReceipt))
      .rejects.toMatchObject({ code: "tool_result_too_large" })
  })

  it("returns phone-like generated spawn IDs intact for the following agent.wait call", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    expect(prepareLifecycleValue(spawnReceipt).safe).not.toEqual(spawnReceipt)

    const output = await lifecycle.completed(spawnCall, spawnReceipt) as typeof spawnReceipt
    const followingWaitInput = { taskIds: [output.taskId] }

    expect(output).toEqual(spawnReceipt)
    expect(followingWaitInput).toEqual({ taskIds: [spawnTaskId] })
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output: spawnReceipt })
    expect(sink.events[0]?.payload.output).toEqual(spawnReceipt)
  })

  it("preserves only a canonical Root sponsorship review receipt and legal task status", () => {
    const identity = { turnId: spawnTurnId, taskId: spawnRootTaskId, rootTaskId: spawnRootTaskId }
    const queued = { taskId: spawnTaskId, status: "queued" }
    const retrying = { taskId: spawnTaskId, status: "retrying" }
    const replayed = { taskId: spawnTaskId, status: "completed" }

    expect(prepareSponsorshipReviewReceipt(queued, identity).safe).toEqual(queued)
    expect(prepareSponsorshipReviewReceipt(retrying, identity).safe).toEqual(retrying)
    expect(prepareSponsorshipReviewReceipt(replayed, identity).safe).toEqual(replayed)
    for (const invalid of [
      { ...queued, unexpected: "private" },
      { taskId: "child-1", status: "queued" },
      { taskId: spawnTaskId, status: "accepted" },
    ]) expect(() => prepareSponsorshipReviewReceipt(invalid, identity)).toThrow("sponsorship_review_receipt_invalid")
    expect(() => prepareSponsorshipReviewReceipt(queued, { ...identity, taskId: "foreign-root" }))
      .toThrow("sponsorship_review_receipt_invalid")
  })

  it("preserves the legacy spawn_subagent alias through lifecycle redaction", async () => {
    const lifecycle = new ToolLifecycle({ sink: new InMemoryToolLifecycleSink() })
    const output = await lifecycle.completed({ ...spawnCall, id: "call-spawn-alias", toolName: "spawn_subagent" }, spawnReceipt)
    expect(output).toEqual(spawnReceipt)
  })

  it.each(["agent.wait", "wait_subagents"])("preserves a generated wait ID and redacts other fields for %s", async toolName => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink, resolveOwner: () => owner })
    const waitId = durableWaitReceipt.waitId
    const receipt = { ...durableWaitReceipt, waitId }
    const output = await lifecycle.completed({ ...call, id: `call-${toolName}`, toolName }, receipt)

    expect(output).toMatchObject({
      waitId,
      status: "ready",
      taskIds: [spawnTaskId],
      matchedTaskIds: [spawnTaskId],
      tasks: [{
        taskId: spawnTaskId,
        status: "completed",
        role: "scout",
        result: {
          summary: "Contact [REDACTED_EMAIL] at [REDACTED_PHONE]",
          privateData: { content: "[REDACTED]" },
        },
        failureReason: null,
      }],
    })
    const safeTasks = (output as { tasks: Array<{ result: { taskId: unknown } }> }).tasks
    expect(safeTasks[0]?.result.taskId).not.toBe(spawnTaskId)
    expect((output as { aggregate: { jobIds: unknown[] } }).aggregate.jobIds).not.toEqual([spawnTaskId])
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output })
    expect(sink.events[0]?.payload.output).toEqual(output)
  })

  it.each(["agent.wait", "wait_subagents"])("fails closed for malformed wait IDs on %s", async toolName => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink, resolveOwner: () => owner })
    await expect(lifecycle.completed({ ...call, id: `call-${toolName}-malformed`, toolName }, {
      waitId: "wait-123",
      status: "ready",
      email: "candidate@example.com",
    })).rejects.toMatchObject({ code: "durable_wait_receipt_invalid" })

    expect(sink.events).toHaveLength(0)
  })

  it.each([
    { label: "malformed", output: { ...durableWaitReceipt, waitId: "wait-123", status: "waiting" } },
    { label: "missing", output: { status: "waiting", deadlineAt: "2026-09-29T12:00:00.000Z", matchedTaskIds: [] } },
  ])("rejects a $label wait ID before persisting a waiting receipt", async ({ output }) => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink, resolveOwner: () => owner })

    await expect(lifecycle.completed({ ...call, toolName: "agent.wait" }, output)).rejects.toMatchObject({
      code: "durable_wait_receipt_invalid",
    })
    expect(sink.events).toHaveLength(0)
  })

  it("routes the child wait alias by resolved owner provenance", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const taskOwner = { kind: "task" } as unknown as ExecutionOwner
    const lifecycle = new ToolLifecycle({ sink, resolveOwner: () => taskOwner })
    const rawWaitId = "12345678-1234-4234-9234-123456789012"
    const output = await lifecycle.completed({ ...call, id: "child-wait", toolName: "wait_subagents" }, { ...durableWaitReceipt, waitId: rawWaitId })
    expect(output).toMatchObject({ waitId: rawWaitId })
    await expect(lifecycle.completed({ ...call, id: "child-agent-wait", toolName: "agent.wait" }, durableWaitReceipt))
      .rejects.toMatchObject({ code: "durable_wait_receipt_invalid" })
  })

  it("keeps generic redaction for canonical wait-shaped IDs on unrelated tools", async () => {
    const lifecycle = new ToolLifecycle({ sink: new InMemoryToolLifecycleSink() })
    const output = await lifecycle.completed(ordinaryCall, { waitId: durableWaitReceipt.waitId })
    expect(output).toEqual({ waitId: "wait-[REDACTED_PHONE]" })
  })

  it("returns the task-bound scheduled Prepare summary to Router and lifecycle events", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const tool: RuntimeToolDefinition = {
      schemaVersion, name: "scheduled.application.prepare", version: "1", description: "Prepare scheduled materials",
      capabilities: ["read", "write"], inputSchema: Type.Object({}, { additionalProperties: false }),
      outputSchema: SCHEDULED_APPLICATION_PREPARE_OUTPUT_SCHEMA, risk: "read", domain: "resume",
      idempotency: "requires_key", timeoutMs: 300_000, requiredCapabilities: [], execute: async () => scheduledPrepareSummary,
    }
    const router = new ToolRouter(new ToolRegistry([tool]), lifecycle)
    const result = await router.execute({ scope: { userId: "user-1" }, sessionId: "session-1", turnId: "turn-1",
      stepId: "prepare-step", taskId: prepareTaskId, capabilities: ["read", "write"] }, {
      id: "call-scheduled-prepare", toolName: "scheduled.application.prepare", toolVersion: "1", input: {},
    })
    const completion = sink.events.find(event => event.phase === "completed")

    expect(result.status).toBe("completed")
    expect(result.output).toEqual(scheduledPrepareSummary)
    expect((result.output as typeof scheduledPrepareSummary).materials[0]?.artifactRef.contentHash).toBe(`sha256:${"c".repeat(64)}`)
    expect(completion?.item).toMatchObject({ type: "tool_result", output: result.output })
    expect(completion?.payload.output).toEqual(result.output)
    expect(Object.keys(result.output as object).sort()).toEqual(Object.keys(scheduledPrepareSummary).sort())
    expect(JSON.stringify({ output: result.output, completion })).not.toContain("resume source body or secret")
  })

  it("stores max-bounded Prepare summaries above the inline lifecycle limit by durable reference", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const summary = maxScheduledPrepareSummary()
    const canonicalSummary = canonicalJson(summary as never)
    expect(Buffer.byteLength(canonicalSummary, "utf8")).toBeGreaterThan(8 * 1024)
    expect(Buffer.byteLength(canonicalSummary, "utf8")).toBeLessThan(1024 * 1024)
    const sourceCallId = "call-large-prepare"
    let persistedValue: unknown
    const put = vi.fn(async (capturedOwner: ExecutionOwner, input: { stepId: string; toolCallId: string; value: unknown }) => {
      const encoded = canonicalJson(input.value as never)
      persistedValue = input.value
      return {
        id: "tool-result-prepare-large", userId: capturedOwner.lease.userId, sessionId: capturedOwner.lease.sessionId,
        turnId: capturedOwner.lease.turnId, stepId: input.stepId,
        taskId: capturedOwner.kind === "turn" ? capturedOwner.taskId : capturedOwner.lease.id,
        toolCallId: input.toolCallId, sanitizedJson: input.value as never,
        sha256: createHash("sha256").update(encoded, "utf8").digest("hex"),
        byteCount: Buffer.byteLength(encoded, "utf8"), createdAt: new Date(), updatedAt: new Date(),
      }
    })
    const durableResults = { put, read: vi.fn() } as unknown as ToolResultReferenceRepository
    const lifecycle = new ToolLifecycle({ sink, durableResults, resolveOwner: () => owner })
    const prepareCall = { ...call, id: sourceCallId, toolName: "scheduled.application.prepare", taskId: prepareTaskId }

    const output = await lifecycle.completed(prepareCall, summary) as { $ref: string; sizeBytes: number; sha256: string }
    const eventContent = JSON.stringify(sink.events)

    expect(output.$ref).toBe("tool-result-prepare-large")
    expect(output.sizeBytes).toBe(Buffer.byteLength(canonicalSummary, "utf8"))
    expect(output.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(Object.keys(output).sort()).toEqual(["$ref", "sha256", "sizeBytes"])
    expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThan(8 * 1024)
    expect(put).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenCalledWith(owner, expect.objectContaining({ stepId: prepareCall.stepId, toolCallId: prepareCall.id }))
    expect(put.mock.calls[0]?.[1].value).toEqual(summary)
    expect(persistedValue).toEqual(summary)
    expect(output.sha256).toBe(createHash("sha256").update(canonicalSummary, "utf8").digest("hex"))
    expect(sink.events).toHaveLength(1)
    expect(sink.events[0]?.item).toMatchObject({ type: "tool_result", output })
    expect(sink.events[0]?.payload.output).toEqual(output)
    expect(validate(ToolResultItemSchema, sink.events[0]!.item)).toBe(true)
    for (const field of ["snapshotDigest", "checkpointDigest", "artifactId", "contentHash", "sourceDigest", "jobId", "resumeText", "coverLetter"]) {
      expect(eventContent).not.toContain(field)
    }
    expect(eventContent).not.toContain(`sha256:${"a".repeat(64)}`)
    expect(eventContent).not.toContain(`sha256:${"c".repeat(64)}`)
    expect(eventContent).not.toContain(`sha256:${"d".repeat(64)}`)
  })

  it.each([
    { label: "oversized source body and secret fields", output: { ...scheduledPrepareSummary, resumeText: "resume source body or secret ".repeat(512), apiKey: "sk_test_private_secret_value" }, taskId: prepareTaskId },
    { label: "mismatched task ID", output: scheduledPrepareSummary, taskId: "subagent-fedcbafe-dcba-4abc-8def-fedcbafedcba" },
    { label: "missing task ID", output: scheduledPrepareSummary, taskId: undefined },
  ])("rejects scheduled Prepare lifecycle output with $label", async ({ output, taskId }) => {
    const sink = new InMemoryToolLifecycleSink()
    const put = vi.fn()
    const durableResults = { put, read: vi.fn() } as unknown as ToolResultReferenceRepository
    const lifecycle = new ToolLifecycle({ sink, durableResults, resolveOwner: () => owner })
    const prepareCall: LifecycleCall = { ...call, toolName: "scheduled.application.prepare", ...(taskId ? { taskId } : {}) }

    await expect(lifecycle.completed(prepareCall, output)).rejects.toMatchObject({
      code: "scheduled_prepare_lifecycle_output_invalid",
      message: "Scheduled Prepare output is invalid",
    })
    expect(sink.events).toHaveLength(0)
    expect(put).not.toHaveBeenCalled()
    expect(JSON.stringify(sink.events)).not.toContain("resume source body or secret")
    expect(JSON.stringify(sink.events)).not.toContain("sk_test_private_secret_value")
  })

  it("keeps generic redaction for the Prepare-shaped output under unrelated tools", async () => {
    const lifecycle = new ToolLifecycle({ sink: new InMemoryToolLifecycleSink() })
    const output = await lifecycle.completed(ordinaryCall, scheduledPrepareSummary) as typeof scheduledPrepareSummary

    expect(output.materials[0]?.artifactRef.contentHash).toBe("[REDACTED]")
  })

  it("persists native spawn, alias, and follow-up receipts inline without redacting generated lineage", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const cases = [
      { call: spawnCall, output: nativeSpawnOutput },
      { call: { ...spawnCall, id: "call-spawn-alias", toolName: "spawn_subagent" }, output: nativeSpawnOutput },
      { call: { ...spawnCall, id: "call-native-followup", toolName: "agent.followup" }, output: nativeFollowupOutput },
    ] as const

    for (const entry of cases) {
      const output = await lifecycle.completed(entry.call, entry.output)
      expect(output).toEqual(entry.output)
      expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThan(8 * 1024)
    }
    expect(sink.events).toHaveLength(cases.length)
    expect(sink.events.map(event => event.payload.output)).toEqual(cases.map(entry => entry.output))
  })

  it("rejects malformed native follow-up envelopes and keeps legacy follow-up redaction", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const malformed = { ...nativeFollowupOutput, nativeCoordination: { ...nativeFollowupOutput.nativeCoordination, child: { ...nativeFollowupOutput.nativeCoordination.child, taskId: spawnTaskId } } }

    await expect(lifecycle.completed({ ...spawnCall, toolName: "agent.followup" }, malformed)).rejects.toMatchObject({ code: "native_coordination_receipt_invalid" })
    expect(sink.events).toHaveLength(0)
    await expect(lifecycle.completed({ ...call, toolName: "agent.followup" }, { message: "Contact candidate@example.com at 202-555-0199" }))
      .resolves.toEqual({ message: "Contact [REDACTED_EMAIL] at [REDACTED_PHONE]" })
  })

  it("fails closed for malformed or extra-field agent.spawn receipts", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })

    await expect(lifecycle.completed(spawnCall, { ...spawnReceipt, email: "candidate@example.com" })).rejects.toMatchObject({
      code: "subagent_spawn_receipt_invalid",
    })
    expect(sink.events).toHaveLength(0)
  })

  it("keeps generic phone and email redaction and rejects malformed TaskGraph receipts", async () => {
    const ordinarySink = new InMemoryToolLifecycleSink()
    const ordinaryLifecycle = new ToolLifecycle({ sink: ordinarySink })
    const ordinary = await ordinaryLifecycle.completed(ordinaryCall, {
      message: "Email candidate@example.com or call 202-555-0199",
    })
    expect(ordinary).toEqual({ message: "Email [REDACTED_EMAIL] or call [REDACTED_PHONE]" })

    const malformedReceipts = [
      { ...planReceipt, extra: "candidate@example.com" },
      { ...planReceipt, nodes: [{ ...planReceipt.nodes[0], extra: "202-555-0199" }, planReceipt.nodes[1]] },
      { ...planReceipt, readyTaskIds: ["subagent-00000000-0000-4000-8000-000000000000"] },
      { ...planReceipt, nodes: [{ ...planReceipt.nodes[0], key: "candidate@example.com" }, planReceipt.nodes[1]] },
      { ...planReceipt, nodes: [{ ...planReceipt.nodes[0], key: "+1 (415) 555-0132" }, planReceipt.nodes[1]] },
      { ...planReceipt, nodes: [{ ...planReceipt.nodes[0], key: "password=private-token-value" }, planReceipt.nodes[1]] },
    ]
    for (const toolName of ["agent.plan", "agent.tailor"] as const) {
      for (const receipt of malformedReceipts) {
        const sink = new InMemoryToolLifecycleSink()
        const lifecycle = new ToolLifecycle({ sink })
        await expect(lifecycle.completed({ ...planCall, toolName }, receipt)).rejects.toMatchObject({ code: "task_graph_receipt_invalid" })
        expect(sink.events).toHaveLength(0)
      }
    }
  })

  it("preserves canonical numeric UUID job IDs only for a validated agent.list page", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const pageCall = { ...call, id: "call-result-page", toolName: "agent.list" }
    const request = { nodeKey: "node-1", expectedRevision: 5, offset: 0 }
    const page = {
      schemaVersion: TASK_GRAPH_RESULT_PAGE_SCHEMA, trust: "untrusted", availability: "available", graphRevision: 5,
      role: "analyst", taskStatus: "completed", resultStatus: "completed", totalCount: 1, evidenceCount: 1,
      offset: 0, nextOffset: null,
      items: [{ jobId: "00000000-0000-4000-8000-000000000000", score: 8, evidenceKinds: ["job"] }],
    }
    await lifecycle.started(pageCall, request)
    const output = await lifecycle.completed(pageCall, page)
    expect(output).toMatchObject({ items: [{ jobId: "00000000-0000-4000-8000-000000000000" }] })
    expect(sink.events.at(-1)?.item).toMatchObject({ type: "tool_result", output })
  })

  it("previews only validated agent.list inputs without reading hostile invalid values", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const legacyCall = { ...call, id: "call-list-legacy-input", toolName: "agent.list" }
    await lifecycle.started(legacyCall, { includeTerminal: true })
    expect(sink.events.at(-1)?.item).toMatchObject({ input: { includeTerminal: true } })

    const getter = vi.fn(() => "candidate@example.com")
    const malformed = { expectedRevision: 1, offset: 0 }
    Object.defineProperty(malformed, "nodeKey", { enumerable: true, get: getter })
    await lifecycle.started({ ...legacyCall, id: "call-list-getter" }, malformed)
    expect(getter).not.toHaveBeenCalled()
    expect(sink.events.at(-1)?.item).toMatchObject({ input: "[invalid agent.list input]" })

    const trap = vi.fn(() => { throw new Error("proxy trap executed") })
    const hostile = new Proxy({}, { ownKeys: trap, get: trap, getOwnPropertyDescriptor: trap })
    await lifecycle.started({ ...legacyCall, id: "call-list-proxy" }, hostile)
    expect(trap).not.toHaveBeenCalled()
    expect(sink.events.at(-1)?.item).toMatchObject({ input: "[invalid agent.list input]" })
  })

  it("fails closed for malformed page mode and page-like legacy output", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const pageCall = { ...call, id: "call-result-page-malformed", toolName: "agent.list" }
    await lifecycle.started(pageCall, { nodeKey: "node-1", expectedRevision: 1, offset: 0 })
    await expect(lifecycle.completed(pageCall, { tasks: [] })).rejects.toMatchObject({ code: "task_graph_result_page_invalid" })
    await expect(lifecycle.completed({ ...pageCall, id: "call-page-marker" }, {
      schemaVersion: TASK_GRAPH_RESULT_PAGE_SCHEMA, availability: "available", email: "secret@example.com",
    })).rejects.toMatchObject({ code: "task_graph_result_page_invalid" })
    expect(sink.events).toHaveLength(1)
  })

  it("preserves generated IDs only in a validated native agent.list result", async () => {
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const rootTaskId = "subagent-00000000-0000-4000-8000-000000000010"
    const childTaskId = "subagent-00000000-0000-4000-8000-000000000011"
    const output = { tasks: [{
      taskId: childTaskId, rootTaskId, parentTaskId: rootTaskId, path: `root/${childTaskId}`, depth: 1,
      role: "scout", taskType: "scout", status: "completed", attemptCount: 1, maxAttempts: 3,
      leaseExpiresAt: null, interruptRequestedAt: null,
      result: { summary: "Contact candidate@example.com at 202-555-0199" }, failureReason: null,
    }] }
    const safeOutput = await lifecycle.completed({ ...call, toolName: "agent.list", taskId: rootTaskId, rootTaskId }, output)

    expect(safeOutput).toMatchObject({ tasks: [{ taskId: childTaskId, rootTaskId, parentTaskId: rootTaskId,
      result: { summary: "Contact [REDACTED_EMAIL] at [REDACTED_PHONE]" } }] })
    expect(sink.events.at(-1)?.item).toMatchObject({ type: "tool_result", output: safeOutput })
  })

  it("keeps the global result-size limit after restoring native task IDs", async () => {
    const lifecycle = new ToolLifecycle({ sink: new InMemoryToolLifecycleSink() })
    const rootTaskId = "root-turn-1"
    const output = { tasks: [{
      taskId: "subagent-00000000-0000-4000-8000-000000000011", rootTaskId, parentTaskId: rootTaskId,
      path: "root/child", depth: 1, role: "scout", taskType: "scout", status: "completed",
      attemptCount: 1, maxAttempts: 3, leaseExpiresAt: null, interruptRequestedAt: null,
      result: { summary: "x".repeat(1_100_000) }, failureReason: null,
    }] }
    await expect(lifecycle.completed({ ...call, toolName: "agent.list", taskId: rootTaskId, rootTaskId }, output))
      .rejects.toMatchObject({ code: "tool_result_too_large" })
  })

  it("keeps generic redaction for legacy agent.list task IDs", async () => {
    const lifecycle = new ToolLifecycle({ sink: new InMemoryToolLifecycleSink() })
    const output = await lifecycle.completed({ ...call, toolName: "agent.list" }, { tasks: [{ taskId: "+353 87 123 4567" }] })
    expect(output).toEqual({ tasks: [{ taskId: "[REDACTED_PHONE]" }] })
  })
})
