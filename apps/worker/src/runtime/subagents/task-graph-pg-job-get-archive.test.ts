import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { MAX_TOOL_RESULT_BYTES, prepareToolResultJson, type CanonicalToolSourceName } from "../tools/tool-result-reference-types.js"
import { isTypedScoutJobGetArchiveNode, readTaskGraphScoutJobGetArchives } from "./task-graph-pg-job-get-archive.js"
import type { TaskGraphVerificationScope } from "./task-graph-pg-verification-receipt-validation.js"
import { parseTaskGraphSnapshot } from "./task-graph-snapshot.js"

const waitProof = vi.hoisted(() => ({ prove: vi.fn() }))
vi.mock("./child-resume-consumed-wait.js", () => ({ proveNormallyConsumedWaitStep: waitProof.prove }))

const scope: TaskGraphVerificationScope = {
  userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root",
  parentTaskId: "root", taskId: "scout", attemptCount: 2,
}
const jobId = "c" + "j".repeat(24)
const ref = "tool-result-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const listing = { job: { id: jobId, source: "greenhouse", location: "Dublin, Ireland", description: "Synthetic listing" } }

function fixture(value = listing, callId = "get-call", archiveId = ref) {
  const prepared = prepareToolResultJson(value, "jobs.get" as CanonicalToolSourceName)
  const archive = {
    id: archiveId, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
    parentTaskId: scope.parentTaskId, taskId: scope.taskId, attempt: scope.attemptCount, stepId: "step",
    toolCallId: callId, sha256: prepared.sha256, byteCount: prepared.bytes, sanitizedJson: prepared.value, stepStatus: "completed",
  }
  const output = { $ref: archive.id, sizeBytes: archive.byteCount, sha256: archive.sha256 }
  const items = [
    { type: "tool_call", stepId: archive.stepId, content: { toolCallId: callId, toolName: "jobs.get", toolVersion: "1", input: { jobId } } },
    { type: "tool_result", stepId: archive.stepId, content: { toolCallId: callId, output } },
  ]
  return { archive, output, items, outcomes: new Map([[callId, "completed" as const]]) }
}

function client(rows: readonly Record<string, unknown>[]) {
  const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows }))
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("readTaskGraphScoutJobGetArchives", () => {
  beforeEach(() => waitProof.prove.mockReset())
  it("excludes native delegation from the common typed Scout gate", () => {
    const nativeDelegation = { schemaVersion: "agent-harness.v2.task-graph.native-delegation.v1", operationKind: "spawn",
      operationId: "native-scout", requestFingerprint: "a".repeat(64), callerTaskId: scope.rootTaskId,
      role: "scout", taskType: "job_discovery", contextDigest: "b".repeat(64), contextBytes: 16 } as const
    const scout = parseTaskGraphSnapshot({ schemaVersion: "agent-harness.v2.task-graph",
      nodes: [{ key: "scout", templateId: "scout", goal: "Inspect saved Job", successCriteria: ["Return a candidate"],
        dependsOn: [], depth: 1, taskId: scope.taskId, verificationDisposition: "typed",
        verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "scout",
          criteria: [{ id: "count", check: { kind: "candidate_count_gte", minimum: 1 } }] } }] }).nodes[0]!
    expect(isTypedScoutJobGetArchiveNode(scout)).toBe(true)
    expect(isTypedScoutJobGetArchiveNode({ ...scout, nativeDelegation })).toBe(false)
  })

  it("uses the current owned occurrence and returns only the facts used by inline verification", async () => {
    const { archive, items, outcomes } = fixture()
    const db = client([archive])

    await expect(readTaskGraphScoutJobGetArchives(db.client, scope, items, outcomes, [], archive.byteCount))
      .resolves.toEqual(new Map([[archive.toolCallId, { job: { id: jobId, source: "greenhouse", location: "Dublin, Ireland" } }]]))

    const [sql, values] = db.query.mock.calls[0]!
    expect(sql).toContain('AND step."attempt" = $7 AND task."attemptCount" = $7')
    expect(sql).toContain('step."status" = \'completed\' OR (step."status" = \'waiting_for_tool\'')
    expect(sql).toContain('archive."stepId" = expected."stepId"')
    expect(sql).toContain('archive."toolCallId" = expected."callId"')
    expect(sql).toContain('AND archive."userId" = $6 AND session."userId" = $6 AND turn."userId" = $6')
    expect(sql).toContain('AND octet_length(archive."sanitizedJson"::text) <= expected."byteCount" * 2')
    expect(values).toEqual([scope.taskId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.parentTaskId,
      scope.userId, scope.attemptCount, JSON.stringify([{ ref, stepId: archive.stepId, callId: archive.toolCallId,
        byteCount: archive.byteCount, sha256: archive.sha256 }]), 2, null, null])
  })

  it("accepts a waiting Step only with a normally consumed same-attempt wait proof for the current owner", async () => {
    const { archive, items, outcomes } = fixture()
    const leaseExpiresAt = new Date("2026-10-22T10:01:00.000Z")
    const ownerLease = { id: scope.taskId, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
      rootTaskId: scope.rootTaskId, ownerId: "worker-1", attemptCount: scope.attemptCount, leaseExpiresAt }
    const archived = { ...archive, stepStatus: "waiting_for_tool", taskStatus: "running", leaseOwner: ownerLease.ownerId,
      leaseExpiresAt, leaseActive: true }
    waitProof.prove.mockResolvedValue({ schemaVersion: "agent-harness.v2.child-consumed-wait-step-proof.v1", waitId: "wait-1",
      stepId: archive.stepId, attempt: scope.attemptCount, toolCallId: "wait-call", sourceResultItemId: "wait-result",
      outcomeStatus: "ready", continuationStepId: "next-step", continuationOrdinal: 1 })

    await expect(readTaskGraphScoutJobGetArchives(client([archived]).client, scope, items, outcomes, [], archive.byteCount, ownerLease))
      .resolves.toEqual(new Map([[archive.toolCallId, { job: { id: jobId, source: "greenhouse", location: "Dublin, Ireland" } }]]))
    expect(waitProof.prove).toHaveBeenCalledWith(expect.anything(), ownerLease, archive.stepId)
  })

  it("rejects a waiting Step without a matching owner lease or complete wait proof", async () => {
    const { archive, items, outcomes } = fixture()
    const expiry = new Date("2026-10-22T10:01:00.000Z")
    const ownerLease = { id: scope.taskId, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
      rootTaskId: scope.rootTaskId, ownerId: "worker-1", attemptCount: scope.attemptCount, leaseExpiresAt: expiry }
    const archived = { ...archive, stepStatus: "waiting_for_tool", taskStatus: "running", leaseOwner: "worker-2",
      leaseExpiresAt: expiry, leaseActive: true }
    await expect(readTaskGraphScoutJobGetArchives(client([archived]).client, scope, items, outcomes, [], archive.byteCount, ownerLease))
      .rejects.toThrow("task_graph_verification_archive_invalid")
    expect(waitProof.prove).not.toHaveBeenCalled()

    const matchingOwner = { ...archived, leaseOwner: ownerLease.ownerId }
    waitProof.prove.mockResolvedValue(undefined)
    await expect(readTaskGraphScoutJobGetArchives(client([matchingOwner]).client, scope, items, outcomes, [], archive.byteCount, ownerLease))
      .rejects.toThrow("task_graph_verification_archive_invalid")

    waitProof.prove.mockResolvedValue({ schemaVersion: "agent-harness.v2.child-consumed-wait-step-proof.v1", waitId: "wait-1",
      stepId: archive.stepId, attempt: scope.attemptCount, toolCallId: "wait-call", sourceResultItemId: "recovered-wait-result:wait-1",
      outcomeStatus: "ready", continuationStepId: "next-step", continuationOrdinal: 1 })
    await expect(readTaskGraphScoutJobGetArchives(client([matchingOwner]).client, scope, items, outcomes, [], archive.byteCount, ownerLease))
      .rejects.toThrow("task_graph_verification_archive_invalid")

    waitProof.prove.mockResolvedValue({ schemaVersion: "agent-harness.v2.child-consumed-wait-step-proof.v1", waitId: "wait-1",
      stepId: archive.stepId, attempt: scope.attemptCount, toolCallId: "wait-call", sourceResultItemId: "wait-result",
      outcomeStatus: "ready", continuationStepId: "", continuationOrdinal: 0 })
    await expect(readTaskGraphScoutJobGetArchives(client([matchingOwner]).client, scope, items, outcomes, [], archive.byteCount, ownerLease))
      .rejects.toThrow("task_graph_verification_archive_invalid")
  })

  it.each([
    ["id", "other-reference"], ["userId", "other-user"], ["sessionId", "other-session"], ["turnId", "other-turn"],
    ["rootTaskId", "other-root"], ["parentTaskId", "other-parent"], ["taskId", "other-task"], ["attempt", 1],
    ["stepId", "other-step"], ["stepStatus", "failed"], ["toolCallId", "other-call"], ["sha256", "0".repeat(64)], ["byteCount", 1],
  ])("rejects a mismatched persisted %s", async (key, value) => {
    const { archive, items, outcomes } = fixture(), db = client([{ ...archive, [key]: value }])
    await expect(readTaskGraphScoutJobGetArchives(db.client, scope, items, outcomes, [], 4096))
      .rejects.toThrow("task_graph_verification_archive_invalid")
  })

  it("rejects canonical content for a different Job and content tampered beneath the correct metadata", async () => {
    const foreign = fixture({ job: { ...listing.job, id: "c" + "k".repeat(24) } })
    const original = fixture()
    const tampered = { ...original.archive, sanitizedJson: { job: { ...listing.job, location: "Cork, Ireland" } } }
    for (const [source, row] of [[foreign, foreign.archive], [original, tampered]] as const) {
      await expect(readTaskGraphScoutJobGetArchives(client([row]).client, scope, source.items, source.outcomes, [], 4096))
        .rejects.toThrow("task_graph_verification_archive_invalid")
    }
  })

  it("fails closed for missing and ambiguous archive rows", async () => {
    const { archive, items, outcomes } = fixture()
    await expect(readTaskGraphScoutJobGetArchives(client([]).client, scope, items, outcomes, [], 4096))
      .rejects.toThrow("task_graph_verification_archive_invalid")
    await expect(readTaskGraphScoutJobGetArchives(client([archive, archive]).client, scope, items, outcomes, [], 4096))
      .rejects.toThrow("task_graph_verification_archive_ambiguous")
  })

  it("rejects bare, over-limit, replayed and shared references before a database archive read", async () => {
    const { archive, output, items, outcomes } = fixture(), db = client([])
    for (const invalidOutput of [{ $ref: ref }, { ...output, sizeBytes: MAX_TOOL_RESULT_BYTES + 1 }]) {
      const badItems = [items[0]!, { ...items[1]!, content: { toolCallId: archive.toolCallId, output: invalidOutput } }]
      await expect(readTaskGraphScoutJobGetArchives(db.client, scope, badItems, outcomes, [], MAX_TOOL_RESULT_BYTES * 2))
        .rejects.toThrow("child_resume_evidence_invalid")
    }
    await expect(readTaskGraphScoutJobGetArchives(db.client, scope, items, outcomes, [
      { currentCallId: archive.toolCallId, sourceCallItem: ["old-call", 1], sourceResultItem: ["old-result", 1] },
    ], 4096)).rejects.toThrow("task_graph_verification_archive_invalid")
    const second = fixture(listing, "second-call")
    await expect(readTaskGraphScoutJobGetArchives(db.client, scope, [...items, ...second.items],
      new Map([...outcomes, ...second.outcomes]), [], 4096)).rejects.toThrow("task_graph_verification_archive_ambiguous")
    expect(db.query).not.toHaveBeenCalled()
  })

  it("budgets archives cumulatively before reading their bodies", async () => {
    const first = fixture(), second = fixture(listing, "second-call", "tool-result-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
    const db = client([])
    await expect(readTaskGraphScoutJobGetArchives(db.client, scope, [...first.items, ...second.items],
      new Map([...first.outcomes, ...second.outcomes]), [], first.archive.byteCount + second.archive.byteCount - 1))
      .rejects.toThrow("task_graph_verification_archive_limit")
    expect(db.query).not.toHaveBeenCalled()
  })
})
