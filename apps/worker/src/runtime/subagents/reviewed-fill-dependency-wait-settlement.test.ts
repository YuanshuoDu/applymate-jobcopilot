import type { PoolClient } from "pg"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import { describe, expect, it, vi } from "vitest"
import { protocolScope } from "../approval/types.js"
import { lockReviewedFillDependencyPark } from "./reviewed-fill-dependency-wait-settlement.js"

const now = new Date("2026-12-02T13:00:00.000Z")
const deadlineAt = new Date(now.getTime() + 10_000), createdAt = new Date(deadlineAt.getTime() - 30_000)
const browserAt = new Date(now.getTime() - 6_000), filledAt = new Date(now.getTime() - 3_000)
const consumedAt = new Date(now.getTime() + 1), expiresAt = new Date(now.getTime() + 60_000)
const waitId = "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a"
const userId = "owner", sessionId = "session", turnId = "fill-turn", rootTaskId = "root"
const fillerTaskId = "filler", ownerId = "child-lease", attemptCount = 2
const applicationTaskId = "application", jobId = "job", approvalId = "application-fill:application:fill-turn"
const approvalItemId = `agent-wait:approval:${approvalId}`, toolCallId = "wait-call", stepId = "step"
const sourceTurnId = "source-turn"
const digestFields = { resourceHash: "1".repeat(64), materialHash: "2".repeat(64), answersHash: "3".repeat(64), nonceHash: "4".repeat(64) }
const rotatedNonceHash = "5".repeat(64)
const authority = { ...digestFields, userId, sessionId, turnId, jobId, toolCallId: `application-submit:${applicationTaskId}`,
  action: "submit_application" as const, revision: 5, expiresAt }
const scopeHash = await hashApprovalScope(protocolScope(authority, digestFields.nonceHash))
const rotatedHash = await hashApprovalScope(protocolScope(authority, rotatedNonceHash))
const selection = { schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId }
const turn = { id: turnId, input: { reviewedApplicationMaterialSource: selection }, revision: 6 }
const dependency = { id: rootTaskId, result: { status: "waiting_for_dependency", stepCount: 2, toolCallCount: 3, finalItemId: null, waitId } }
const filler = { id: fillerTaskId, status: "completed", role: "application_filler", failureReason: null, result: { status: "filled_for_user_review" },
  applicationTaskId, jobId, browserAt, filledAt, browserActor: "worker", filledActor: "worker", filledData: { turnId },
  browser: { schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1",
    userId, sessionId, fillTurnId: turnId, jobId, applicationTaskId, fillerTaskId, attemptCount,
    leaseOwner: ownerId, leaseExpiresAt: expiresAt.toISOString(), sourceTurnId, rootTaskId: "source-root", graphRevision: 7,
    writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "review-call", reviewHash: `sha256:${"c".repeat(64)}`,
    artifactId: "artifact", version: 3, contentHash: `sha256:${"d".repeat(64)}`, sourceDigest: `sha256:${"e".repeat(64)}` } }
const request = { idempotencyKey: "wait-key", taskIds: [fillerTaskId], mode: "all", timeoutMs: 30_000 }
const wait = { id: waitId, stepId, status: "waiting", targetTaskIds: [fillerTaskId], matchedTaskIds: [], mode: "all",
  result: { request: { targetTaskIds: request.taskIds, mode: request.mode, timeoutMs: request.timeoutMs } },
  idempotencyKey: request.idempotencyKey, createdAt, deadlineAt,
  call: { toolCallId, toolName: "agent.wait", input: request, status: "completed", errorCode: null },
  observed: { toolCallId, errorCode: null, output: { waitId, status: "waiting", taskIds: [fillerTaskId], matchedTaskIds: [], deadlineAt: deadlineAt.toISOString() } } }
const approvedAt = new Date(now.getTime() - 1_000)
const approvalContent = { waitKind: "approval", approvalId, toolCallId: `application-submit:${applicationTaskId}`,
  action: "submit_application", title: "title", body: "body", impact: { externalSubmission: true, jobId },
  scopeHash, receiptRevision: 5, expiresAt: expiresAt.toISOString(), decision: null }
const approval = { ...digestFields, status: "pending", revision: 5, scopeHash, expiresAt, title: "title", body: "body", decidedAt: null, content: approvalContent }
const eventScope = { sessionId, turnId, taskId: applicationTaskId, correlationId: approvalId }
const issued = { ...eventScope, id: "issued", itemId: null, type: "approval.requested", actor: "orchestrator", sequence: "10", causationId: null,
  idempotencyKey: `approval:${approvalId}:requested`, payload: { approvalId, revision: 5, action: "submit_application", scopeHash } }
const rotation = { ...eventScope, id: "rotation", itemId: approvalItemId, type: "approval.receipt_rotated", actor: "system", sequence: "11", causationId: null,
  idempotencyKey: `approval:${approvalId}:receipt-rotated:${rotatedHash}`, payload: { approvalId: "[REDACTED]", revision: 5, scopeHash: rotatedHash } }
const resolved = { ...eventScope, id: "resolved", itemId: approvalItemId, causationId: approvalItemId, type: "approval.resolved", actor: "user", sequence: "12",
  idempotencyKey: "agent-wait-command:decision", payload: { waitKind: "approval", waitId: approvalId, itemId: approvalItemId,
    turnId, toolCallId: approvalContent.toolCallId, status: "approved", nextTurnRevision: 7, answerAvailable: false } }
const ready = { waitId, status: "ready", targetTaskIds: [fillerTaskId], matchedTaskIds: [fillerTaskId],
  tasks: [{ taskId: fillerTaskId, status: "completed", role: "application_filler", failureReason: null, result: { status: "filled_for_user_review" } }] }

function fixture(options: { turns?: unknown[]; roots?: unknown[]; fills?: unknown[]; waits?: unknown[]; approvals?: unknown[];
  issues?: unknown[]; rotations?: unknown[]; decisions?: unknown[]; graph?: unknown[]; updateCount?: number; receiptCount?: number } = {}) {
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    if (sql.includes("FOR UPDATE OF turn")) return { rows: options.turns ?? [turn] }
    if (sql.includes('SELECT "id","result" FROM "sub_agent_tasks"')) return { rows: options.roots ?? [dependency] }
    if (sql.includes("FOR UPDATE OF app")) return { rows: options.fills ?? [filler] }
    if (sql.includes('FROM "agent_approvals"')) return { rows: options.approvals ?? [approval] }
    if (sql.includes('ORDER BY "sequence"::bigint DESC')) {
      switch (values?.[2]) {
        case "approval.requested": return { rows: options.issues ?? [issued] }
        case "approval.receipt_rotated": return { rows: options.rotations ?? [] }
        case "approval.resolved": return { rows: options.decisions ?? [] }
      }
    }
    if (sql.includes('FROM "agent_wait_conditions" AS wait')) return { rows: options.waits ?? [wait] }
    if (sql.includes('item."type" = \'task_graph\'')) return { rows: options.graph ?? [{ content: {
      schemaVersion: "agent-harness.v2.task-graph", nodes: [{ key: "fill", taskId: fillerTaskId, templateId: "application_filler",
        depth: 1, goal: "Fill for review", dependsOn: [], successCriteria: ["Fill the reviewed form"] }],
    } }] }
    if (sql.includes('UPDATE "agent_wait_conditions"')) return { rows: [{ id: waitId, consumedAt }], rowCount: options.updateCount ?? 1 }
    if (sql.includes('INSERT INTO "application_task_events"')) return { rows: [], rowCount: options.receiptCount ?? 1 }
    throw new Error("unexpected reviewed Fill Wait SQL")
  })
  const client = { query } as unknown as PoolClient
  const prepare = () => lockReviewedFillDependencyPark(client, { userId, sessionId, turnId, rootTaskId, fillerTaskId, attemptCount, ownerId })
  const settle = async () => (await prepare())?.(now)
  const writes = () => query.mock.calls.filter(([sql]) => sql.includes('UPDATE "agent_wait_conditions"') || sql.includes('INSERT INTO "application_task_events"'))
  return { query, prepare, settle, writes }
}

describe("reviewed Fill dependency Wait settlement", () => {
  it("locks Turn before Root, consumes the exact native wait, and appends the single receipt before return", async () => {
    const test = fixture()
    await test.settle()
    const [[turnSql], [rootSql], [fillerSql]] = test.query.mock.calls
    expect(turnSql).toContain("'turn.interrupt.requested','turn.interrupted'")
    expect(turnSql).toContain("session.pause_requested")
    expect(rootSql).toContain("FOR UPDATE")
    expect(fillerSql).toContain("filler.\"completedAt\"=$7")
    const [update, event] = test.writes()
    expect(update?.[0]).toContain("wait.\"deadlineAt\">stamp.\"at\"")
    expect(update?.[1]?.[0]).toBe(JSON.stringify([fillerTaskId]))
    expect(JSON.parse(String(update?.[1]?.[1]))).toEqual(ready)
    expect(update?.[1]?.slice(2)).toEqual([waitId, userId, sessionId, turnId, rootTaskId, expiresAt])
    expect(event?.[1]?.slice(1, 4)).toEqual([applicationTaskId, "reviewed_fill_dependency_wait_consumed", "worker"])
    expect(JSON.parse(String(event?.[1]?.[5]))).toMatchObject({ waitId, waitStepId: stepId, waitToolCallId: toolCallId,
      fillerTaskId, fillerAttemptCount: attemptCount, targetTaskIds: [fillerTaskId], matchedTaskIds: [fillerTaskId], reason: "submit_application_approval",
      consumedAt: consumedAt.toISOString(), stepCount: 2, toolCallCount: 3 })
    expect(event?.[1]?.[6]).toEqual(consumedAt)
  })

  it("accepts the exact user decision if it beats child finish, with authenticated latest rotation", async () => {
    const test = fixture({ turns: [{ ...turn, revision: 7 }], approvals: [{ ...approval, status: "approved",
      decidedAt: approvedAt, scopeHash: rotatedHash, nonceHash: rotatedNonceHash,
      content: { ...approvalContent, scopeHash: rotatedHash, decision: "approved", respondedAt: approvedAt.toISOString(), responseAvailable: true } }],
    rotations: [rotation], decisions: [resolved] })
    await test.settle()
    expect(test.writes()).toHaveLength(2)
  })

  it("binds archived output through the same completed Step invocation and exact durable Wait", async () => {
    const output = { $ref: "tool-result-ba596620-8ff0-4847-a57d-1a2fc450bb83", sizeBytes: 16_384, sha256: "6".repeat(64) }
    const archived = { ...wait, observed: { ...wait.observed, output } }
    const exact = fixture({ waits: [archived] })
    await exact.settle()
    expect(exact.writes()).toHaveLength(2)
    const [sql, values] = exact.query.mock.calls.find(([query]) => query.includes('FROM "agent_wait_conditions" AS wait')) ?? []
    expect(sql).toContain('call_item."stepId"=step."id"')
    expect(sql).toContain('observed."content"->>\'toolCallId\'=call_item."content"->>\'toolCallId\'')
    expect(sql).toContain('wait."parentTaskId"=$4')
    expect(values).toEqual([userId, sessionId, turnId, rootTaskId, waitId])
    const foreign = fixture({ waits: [{ ...archived, idempotencyKey: "another-invocation" }] })
    await foreign.settle()
    expect(foreign.writes()).toEqual([])
    const malformed = fixture({ waits: [{ ...archived, observed: { ...archived.observed, output: { ...output, extra: true } } }] })
    await malformed.settle()
    expect(malformed.writes()).toEqual([])
  })

  it.each([
    { turns: [] }, { turns: [{ ...turn, input: {} }] }, { roots: [{ ...dependency, result: { ...dependency.result, waitId: "not-an-original-wait" } }] },
    { fills: [] }, { fills: [filler, filler] }, { fills: [{ ...filler, browser: { ...filler.browser, attemptCount: 1 } }] },
    { fills: [{ ...filler, browser: { ...filler.browser, userId: "foreign" } }] }, { fills: [{ ...filler, filledActor: "user" }] },
    { approvals: [] }, { approvals: [{ ...approval, scopeHash: rotatedHash }] }, { issues: [issued, issued] },
    { rotations: [rotation] }, { decisions: [resolved] },
    { waits: [] }, { waits: [wait, wait] }, { waits: [{ ...wait, targetTaskIds: ["other"] }] },
    { waits: [{ ...wait, matchedTaskIds: [fillerTaskId] }] }, { waits: [{ ...wait, status: "timed_out" }] },
    { waits: [{ ...wait, observed: { ...wait.observed, output: { ...wait.observed.output, waitId: "other" } } }] }, { graph: [] },
  ])("rejects incomplete or changed live facts before writing", async options => {
    const test = fixture(options)
    await test.settle()
    expect(test.writes()).toEqual([])
  })

  it("emits no receipt if deadline or Wait CAS is lost", async () => {
    const test = fixture({ updateCount: 0 })
    await test.settle()
    expect(test.writes()).toHaveLength(1)
  })

  it("throws to roll back consumption if the same-transaction receipt cannot be confirmed", async () => {
    const test = fixture({ receiptCount: 0 })
    await expect(test.settle()).rejects.toThrow("reviewed_fill_dependency_settlement_unconfirmed")
    expect(test.writes()).toHaveLength(2)
  })
})
