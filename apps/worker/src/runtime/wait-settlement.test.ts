import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { assertWakeupEvent, lockReviewedRootLease, reviewedWaitReference, verifyReviewedWait } from "./wait-settlement.js"
import type { AgentTurnWakeupPayload } from "./wakeup/types.js"

const intent = { kind: "reviewed_application_review", version: 1, jobId: "job-1", sourceTurnId: "source-turn-1" }
const envelope = { clientMessageId: "request-1", content: [{ type: "text", text: "Review" }], goal: "Review", intent }
const ids = {
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-turn-1", jobId: "job-1",
  approvalId: "reviewed-application-review:turn-1", itemId: "agent-wait:approval:reviewed-application-review:turn-1",
  toolCallId: "review_application:turn-1",
}
const expiresAt = "2026-09-07T00:15:00.000Z"
const decidedAt = "2026-09-07T00:14:00.000Z"
const scopeHash = `sha256:${"a".repeat(64)}`
const resolvedWake: AgentTurnWakeupPayload = {
  eventId: "event-wakeup", sessionId: ids.sessionId, turnId: ids.turnId, itemId: ids.itemId,
  waitKind: "approval", waitId: ids.approvalId, toolCallId: ids.toolCallId, status: "approved", nextTurnRevision: 6,
}

function rows(status: "pending" | "approved" | "rejected" = "approved") {
  const decided = status !== "pending"
  const payload = {
    waitKind: "approval", waitId: ids.approvalId, itemId: ids.itemId, turnId: ids.turnId,
    toolCallId: ids.toolCallId, status: decided ? status : "approved", nextTurnRevision: decided ? 6 : 5, answerAvailable: false,
  }
  const resolution = {
    id: "event-resolved", sessionId: ids.sessionId, turnId: ids.turnId, itemId: ids.itemId,
    taskId: "application-task-1", type: "approval.resolved", actor: "user", correlationId: ids.approvalId,
    causationId: ids.itemId, payload,
  }
  const wakeup = {
    id: resolvedWake.eventId, sessionId: ids.sessionId, turnId: ids.turnId, itemId: ids.itemId,
    taskId: null, type: "turn.wakeup", actor: "user", correlationId: ids.turnId,
    causationId: resolution.id, payload,
  }
  return {
    approval: {
      id: ids.approvalId, userId: ids.userId, sessionId: ids.sessionId, turnId: ids.turnId,
      taskId: "application-task-1", jobId: ids.jobId, type: "review_application", status,
      title: "Review selected application",
      body: "Approve these reviewed materials for a later form fill. This approval does not authorize submission.",
      payload: { applicationTaskId: "application-task-1", jobId: ids.jobId }, toolCallId: ids.toolCallId,
      scopeHash, revision: 4, expiresAt: new Date(expiresAt), decidedAt: decided ? new Date(decidedAt) : null, consumedAt: null,
    },
    item: {
      status: decided ? "completed" : "started", taskId: null, stepId: null, revision: decided ? 1 : 0,
      content: {
        waitKind: "approval", approvalId: ids.approvalId, toolCallId: ids.toolCallId, action: "review_application",
        title: "Review selected application",
        body: "Approve these reviewed materials for a later form fill. This approval does not authorize submission.",
        impact: { externalSubmission: false, jobId: ids.jobId }, scopeHash, receiptRevision: 4, expiresAt,
        decision: decided ? status : null,
        ...(decided ? { responseAvailable: true, respondedAt: decidedAt } : {}),
      },
    },
    resolution,
    wakeup,
  }
}

function proofClient(data = rows()) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('FROM "agent_approvals"')) return { rows: [data.approval], rowCount: 1 }
    if (sql.includes('FROM "agent_items"')) return { rows: [data.item], rowCount: 1 }
    if (sql.includes('"type" = \'approval.resolved\'')) return { rows: [data.resolution], rowCount: 1 }
    if (sql.includes('"type" = \'turn.wakeup\' LIMIT 2')) return { rows: [data.wakeup], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  })
  return { query } as unknown as pg.PoolClient & { query: typeof query }
}

describe("canonical reviewed application wait settlement", () => {
  it("recognizes only the closed user-origin intent and derives stable wait ids", () => {
    expect(reviewedWaitReference({ turnId: ids.turnId, source: "user", executionMode: "canonical_task_graph", input: envelope }))
      .toEqual({ kind: "valid", value: { jobId: ids.jobId, approvalId: ids.approvalId, itemId: ids.itemId, toolCallId: ids.toolCallId } })
    expect(reviewedWaitReference({ turnId: ids.turnId, source: "automation", executionMode: "canonical_task_graph", input: envelope }).kind).toBe("invalid")
    expect(reviewedWaitReference({ turnId: ids.turnId, source: "user", executionMode: "canonical_task_graph", input: { ...envelope, intent: { ...intent, extra: true } } }).kind).toBe("invalid")
    expect(reviewedWaitReference({ turnId: ids.turnId, source: "user", executionMode: "canonical_task_graph", input: { ...envelope, intent: { ...intent, jobId: " job-1 " } } }).kind).toBe("invalid")
    expect(reviewedWaitReference({ turnId: ids.turnId, source: "user", executionMode: "canonical_task_graph", input: { ...envelope, selectedJobPreparation: { jobId: ids.jobId } } }).kind).toBe("invalid")
    expect(reviewedWaitReference({ turnId: ids.turnId, source: "user", executionMode: "canonical_task_graph", input: { input: envelope } }).kind).toBe("invalid")
    expect(reviewedWaitReference({ turnId: ids.turnId, source: "user", executionMode: "canonical_task_graph", input: { goal: "ordinary" } }).kind).toBe("none")
  })

  it("allows the exact pending issuer receipt to settle before the user decides", async () => {
    const data = rows("pending"), client = proofClient(data), reference = reviewedWaitReference({
      turnId: ids.turnId, source: "user", executionMode: "canonical_task_graph", input: envelope,
    })
    expect(reference.kind).toBe("valid")
    if (reference.kind !== "valid") return
    await expect(verifyReviewedWait(client, { identity: { ...ids }, reference: reference.value, turnRevision: 5, phase: "settle" }))
      .resolves.toEqual({ status: "pending", applicationTaskId: "application-task-1" })
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('FROM "agent_approvals"'), [ids.approvalId, ids.userId, ids.sessionId, ids.turnId, ids.jobId])
  })

  it.each(["approved", "rejected"] as const)("binds a completed %s Wait to its exact event and wakeup", async status => {
    const data = rows(status), client = proofClient(data), reference = reviewedWaitReference({
      turnId: ids.turnId, source: "user", executionMode: "canonical_task_graph", input: envelope,
    })
    expect(reference.kind).toBe("valid")
    if (reference.kind !== "valid") return
    await expect(verifyReviewedWait(client, { identity: { ...ids }, reference: reference.value, turnRevision: 6,
      phase: "resolved-wakeup", wakeup: { ...resolvedWake, status }, item: data.item }))
      .resolves.toEqual({ status, applicationTaskId: "application-task-1" })
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('FROM "agent_events"'), [ids.sessionId, ids.turnId, ids.itemId])
  })

  it("rejects approval task ids, outcomes and event identity that do not match the issuer Wait", async () => {
    const mismatched = rows()
    mismatched.approval.taskId = ids.rootTaskId
    const client = proofClient(mismatched), reference = reviewedWaitReference({
      turnId: ids.turnId, source: "user", executionMode: "canonical_task_graph", input: envelope,
    })
    expect(reference.kind).toBe("valid")
    if (reference.kind !== "valid") return
    await expect(verifyReviewedWait(client, { identity: { ...ids }, reference: reference.value, turnRevision: 6,
      phase: "resolved-wakeup", wakeup: resolvedWake })).resolves.toBeNull()
  })

  it.each(["different response time", "noncanonical response time", "noncanonical expiry", "at expiry", "after expiry"] as const)("rejects a resolved receipt with %s", async mismatch => {
    const data = rows(), reference = reviewedWaitReference({ turnId: ids.turnId, source: "user", executionMode: "canonical_task_graph", input: envelope })
    if (reference.kind !== "valid") throw new Error("fixture_reference_invalid")
    if (mismatch === "different response time") data.item.content.respondedAt = "2026-09-07T00:13:00.000Z"
    else if (mismatch === "noncanonical response time") data.item.content.respondedAt = "2026-09-07T01:14:00+01:00"
    else if (mismatch === "noncanonical expiry") data.item.content.expiresAt = "2026-09-07T01:15:00+01:00"
    else {
      const time = mismatch === "at expiry" ? expiresAt : "2026-09-07T00:16:00.000Z"
      data.approval.decidedAt = new Date(time)
      data.item.content.respondedAt = time
    }
    await expect(verifyReviewedWait(proofClient(data), { identity: { ...ids }, reference: reference.value,
      turnRevision: 6, phase: "resolved-wakeup", wakeup: resolvedWake })).resolves.toBeNull()
  })

  it("locks only the exact live Root linked to the active Turn owner", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [{ id: ids.rootTaskId, status: "running", leaseOwner: "worker-1" }], rowCount: 1 }))
    const client = { query } as unknown as pg.PoolClient
    await expect(lockReviewedRootLease(client, { userId: ids.userId, sessionId: ids.sessionId, turnId: ids.turnId,
      rootTaskId: ids.rootTaskId, ownerId: "worker-1", leaseVersion: 3 })).resolves.toBe(true)
    expect(query.mock.calls[0]?.[0]).toContain('turn."rootTaskId" = root."id"')
    expect(query.mock.calls[0]?.[0]).toContain('root."leaseOwner" = $5')
    expect(query.mock.calls[0]?.[0]).toContain("root.\"status\" = 'waiting_for_user' AND root.\"leaseOwner\" IS NULL")
    expect(query.mock.calls[0]?.[1]).toEqual([ids.userId, ids.sessionId, ids.turnId, ids.rootTaskId, "worker-1", 3])

    const settled = { query: vi.fn(async (_sql: string, _values?: unknown[]) => ({
      rows: [{ id: ids.rootTaskId, status: "waiting_for_user", leaseOwner: null }], rowCount: 1,
    })) } as unknown as pg.PoolClient
    await expect(lockReviewedRootLease(settled, { userId: ids.userId, sessionId: ids.sessionId, turnId: ids.turnId,
      rootTaskId: ids.rootTaskId, ownerId: "worker-1", leaseVersion: 3 })).resolves.toBe(true)

    const missing = { query: vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [], rowCount: 0 })) } as unknown as pg.PoolClient
    await expect(lockReviewedRootLease(missing, { userId: ids.userId, sessionId: ids.sessionId, turnId: ids.turnId,
      rootTaskId: ids.rootTaskId, ownerId: "worker-1", leaseVersion: 3 })).resolves.toBe(false)
  })

  it("retains the original event-lineage rejection", async () => {
    const client = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as unknown as pg.PoolClient
    await expect(assertWakeupEvent(client, resolvedWake)).rejects.toMatchObject({ code: "event_lineage_mismatch" })
  })
})
