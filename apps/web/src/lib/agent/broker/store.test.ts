import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PrismaClient } from "@prisma/client"

const reviewed = vi.hoisted(() => ({ read: vi.fn() }))
const sourceFence = vi.hoisted(() => ({ acquire: vi.fn() }))
vi.mock("../approval/reviewed-application-review-decision", () => ({ readReviewedApplicationReviewDecision: reviewed.read }))
vi.mock("../source-material-fence", () => ({ acquireSourceMaterialFence: sourceFence.acquire }))

import { answerQuestion, createQuestionWait, decideApproval } from "./store"
import { redactSensitiveValue } from "@jobcopilot/shared"
import { projectApprovalLedgerRow } from "@/components/agent-workspace/v2/approval-ledger-parser"
import { createApprovalLedgerState, reduceApprovalLedger, selectApprovalLedgerProjection } from "@/components/agent-workspace/v2/approval-ledger-view"
import { normalizeTimelineEvent } from "@/components/agent-workspace/v2/timeline-event-normalizer"
import * as reviewedReplay from "../approval/reviewed-fill-handoff-outbox"

type Row = Record<string, any> // Test fixture rows mirror Prisma JSON records.

function fakeDb(taskId: string | null = null) {
  const turn: Row = { id: "turn_1", status: "in_progress", revision: 4 }
  const item: Row = {
    id: "agent-wait:question:question_1", status: "started", revision: 0,
    content: { waitKind: "question", questionId: "question_1", toolCallId: "call_1", stage: "profile", question: "Work authorisation?", options: [{ value: "yes", label: "Yes" }], answerAvailable: false },
  }
  const approval: Row = {
    id: "approval_1", sessionId: "session_1", userId: "user_1", turnId: "turn_1", taskId, toolCallId: "call_approval", type: "submit_application",
    status: "pending", revision: 4, scopeHash: "scope_hash", nonceHash: "nonce_hash", expiresAt: new Date("2026-09-02T00:00:00.000Z"),
  }
  const events: Row[] = []
  const outbox: Row[] = []
  const taskEvents: Row[] = []
  const tx = {
    $queryRaw: vi.fn(async (query: unknown) => {
      const strings = (query as { strings?: readonly string[] }).strings ?? []
      const sql = strings.join(" ")
      if (sql.includes('FROM "agent_sessions"')) return [{ id: "session_1" }]
      if (sql.includes('FROM "agent_turns"')) return [{ id: "turn_1" }]
      if (sql.includes('FROM "agent_approvals"')) return [{ id: approval.id }]
      if (sql.includes('FROM "agent_events"')) return [{ hasRequest: true, hasRevision: false }]
      return [{ eventSequence: BigInt(9) }]
    }),
    agentTurn: {
      findFirst: vi.fn(async () => ({ ...turn })),
      updateMany: vi.fn(async ({ where }: { where: Row }) => {
        if (where.revision !== turn.revision || where.id !== turn.id) return { count: 0 }
        turn.revision += 1
        if (where.status !== "waiting_for_user" && where.status !== "waiting_for_approval") turn.status = "waiting_for_user"
        return { count: 1 }
      }),
    },
    agentItem: {
      create: vi.fn(async ({ data }: { data: Row }) => { Object.assign(item, data); return data }),
      findFirst: vi.fn(async () => item),
      updateMany: vi.fn(async ({ data }: { data: Row }) => { Object.assign(item, data); item.status = "completed"; item.revision += 1; return { count: 1 } }),
      findMany: vi.fn(async () => []),
    },
    agentApproval: {
      findFirst: vi.fn(async () => ({ ...approval })),
      updateMany: vi.fn(async ({ data }: { where: Row; data: Row }) => { Object.assign(approval, data); return { count: 1 } }),
    },
    agentEvent: {
      findFirst: vi.fn(async ({ where }: { where: Row }) => events.find((event) => event.idempotencyKey === where.idempotencyKey) ?? null),
      create: vi.fn(async ({ data }: { data: Row }) => { const event = { ...data, id: data.id ?? `event_${events.length + 1}`, sequence: BigInt(events.length + 10) }; events.push(event); return event }),
    },
    agentOutbox: { create: vi.fn(async ({ data }: { data: Row }) => { outbox.push(data); return data }) },
    applicationTaskEvent: {
      create: vi.fn(async ({ data }: { data: Row }) => { taskEvents.push(data); return data }),
      findMany: vi.fn(async () => taskEvents),
    },
  }
  const db = { $transaction: vi.fn(async (work: (value: typeof tx) => Promise<unknown>) => work(tx)) } as unknown as PrismaClient
  return { db, tx, turn, item, approval, events, outbox, taskEvents, approvalUpdateMany: tx.agentApproval.updateMany }
}

beforeEach(() => {
  reviewed.read.mockReset().mockResolvedValue({ status: "legacy" })
  sourceFence.acquire.mockReset().mockResolvedValue(undefined)
})

describe("Agent wait broker", () => {
  it("returns only the checked reviewed duplicate without a second CAS or handoff", async () => {
    const fake = fakeDb("application_task_1")
    fake.turn.status = "waiting_for_approval"; fake.turn.revision = 5
    fake.approval.type = "review_application"; fake.approval.jobId = "job_1"
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }
    reviewed.read.mockResolvedValue({ status: "reviewed_approved", jobId: "job_1", sourceTurnId: "source_turn_1" })
    const input = { waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "review_duplicate", decision: "approved" as const, now: new Date("2026-09-01T00:00:00.000Z"), receiptNonce: "nonce" }
    const first = await decideApproval(fake.db, input)
    const replay = vi.spyOn(reviewedReplay, "exactReviewedApprovalReplay").mockResolvedValueOnce(true)
    const second = await decideApproval(fake.db, input)
    expect(second).toMatchObject({ disposition: "duplicate", sequence: first.sequence })
    expect(replay).toHaveBeenCalledOnce()
    expect(fake.approvalUpdateMany).toHaveBeenCalledOnce()
    expect(fake.taskEvents).toHaveLength(1)
    expect(fake.outbox.filter(row => row.topic === "agent.reviewed-fill.dispatch")).toHaveLength(1)
    replay.mockRestore()
  })
  it("commits an approved reviewed source with one handoff in the same broker transaction", async () => {
    const fake = fakeDb("application_task_1")
    fake.turn.status = "waiting_for_approval"; fake.turn.revision = 5
    fake.approval.type = "review_application"; fake.approval.jobId = "job_1"
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }
    reviewed.read.mockResolvedValue({ status: "reviewed_approved", jobId: "job_1", sourceTurnId: "source_turn_1" })
    const result = await decideApproval(fake.db, {
      waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "review_decision_1", decision: "approved", now: new Date("2026-09-01T00:00:00.000Z"),
      receiptNonce: "private-review-nonce", requestedSourceTurnId: "source_turn_1",
    })
    expect(result).toMatchObject({ disposition: "resolved", status: "approved", turnId: "turn_1" })
    expect(reviewed.read).toHaveBeenCalledWith(fake.tx, expect.objectContaining({ sourceMaterialFenceAcquired: true,
      receiptNonce: "private-review-nonce", requestedSourceTurnId: "source_turn_1" }))
    expect(fake.approvalUpdateMany).toHaveBeenCalledOnce()
    expect(fake.taskEvents).toEqual([expect.objectContaining({ taskId: "application_task_1", type: "reviewed_material_source_bound",
      data: expect.objectContaining({ approvalId: "approval_1", reviewTurnId: "turn_1", jobId: "job_1", sourceTurnId: "source_turn_1" }) })])
    expect(fake.outbox.filter(row => row.topic === "agent.reviewed-fill.dispatch")).toEqual([expect.objectContaining({
      aggregateId: "session_1", idempotencyKey: "agent-reviewed-fill:approval_1",
      payload: expect.objectContaining({ userId: "user_1", approvalId: "approval_1", applicationTaskId: "application_task_1", predecessorTurnId: "turn_1" }),
    })])
    expect(JSON.stringify([...fake.taskEvents, ...fake.outbox])).not.toContain("private-review-nonce")
    const sql = fake.tx.$queryRaw.mock.calls.map(([query]) => ((query as { strings?: readonly string[] }).strings ?? []).join(" "))
    const sessionIndex = sql.findIndex(text => text.includes('FROM "agent_sessions"'))
    const turnIndex = sql.findIndex(text => text.includes('FROM "agent_turns"') && text.includes("FOR UPDATE"))
    const approvalIndex = sql.findIndex(text => text.includes('FROM "agent_approvals"') && text.includes("FOR UPDATE"))
    const order = fake.tx.$queryRaw.mock.invocationCallOrder
    expect([sessionIndex, turnIndex, approvalIndex].every(index => index >= 0)).toBe(true)
    expect(sourceFence.acquire.mock.invocationCallOrder[0]).toBeLessThan(order[sessionIndex]!)
    expect(order[sessionIndex]).toBeLessThan(order[turnIndex]!)
    expect(order[turnIndex]).toBeLessThan(order[approvalIndex]!)
    expect(order[approvalIndex]).toBeLessThan(reviewed.read.mock.invocationCallOrder[0]!)
    expect(reviewed.read.mock.invocationCallOrder[0]).toBeLessThan(fake.approvalUpdateMany.mock.invocationCallOrder[0]!)
    expect(fake.approvalUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(fake.tx.applicationTaskEvent.create.mock.invocationCallOrder[0]!)
    expect(fake.tx.applicationTaskEvent.create.mock.invocationCallOrder[0]).toBeLessThan(fake.tx.agentItem.updateMany.mock.invocationCallOrder[0]!)
  })

  it.each(["reviewed_rejected", "unavailable"] as const)("keeps %s from creating reviewed fill work", async status => {
    const fake = fakeDb("application_task_1")
    fake.turn.status = "waiting_for_approval"; fake.turn.revision = 5
    fake.approval.type = "review_application"; fake.approval.jobId = "job_1"
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }
    reviewed.read.mockResolvedValue({ status })
    const result = decideApproval(fake.db, { waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1",
      expectedRevision: 5, clientMessageId: `review_${status}`, decision: status === "reviewed_rejected" ? "rejected" : "approved",
      now: new Date("2026-09-01T00:00:00.000Z") })
    if (status === "unavailable") {
      await expect(result).rejects.toMatchObject({ code: "wait_scope_mismatch" })
      expect(fake.approvalUpdateMany).not.toHaveBeenCalled()
      expect(fake.tx.agentItem.updateMany).not.toHaveBeenCalled()
    } else await expect(result).resolves.toMatchObject({ disposition: "resolved", status: "rejected" })
    expect(fake.taskEvents).toHaveLength(0)
    expect(fake.outbox.filter(row => row.topic === "agent.reviewed-fill.dispatch")).toHaveLength(0)
  })

  it("does not write a reviewed handoff when the approval CAS loses", async () => {
    const fake = fakeDb("application_task_1")
    fake.turn.status = "waiting_for_approval"; fake.turn.revision = 5
    fake.approval.type = "review_application"; fake.approval.jobId = "job_1"
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }
    reviewed.read.mockResolvedValue({ status: "reviewed_approved", jobId: "job_1", sourceTurnId: "source_turn_1" })
    fake.approvalUpdateMany.mockResolvedValueOnce({ count: 0 })
    await expect(decideApproval(fake.db, { waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1",
      expectedRevision: 5, clientMessageId: "review_lost_cas", decision: "approved", now: new Date("2026-09-01T00:00:00.000Z") }))
      .rejects.toMatchObject({ code: "wait_not_pending" })
    expect(fake.taskEvents).toHaveLength(0)
    expect(fake.outbox).toHaveLength(0)
    expect(fake.tx.agentItem.updateMany).not.toHaveBeenCalled()
  })

  it("propagates a failed Wait write after the handoff so the transaction can roll back", async () => {
    const fake = fakeDb("application_task_1")
    fake.turn.status = "waiting_for_approval"; fake.turn.revision = 5
    fake.approval.type = "review_application"; fake.approval.jobId = "job_1"
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }
    reviewed.read.mockResolvedValue({ status: "reviewed_approved", jobId: "job_1", sourceTurnId: "source_turn_1" })
    fake.tx.agentItem.updateMany.mockRejectedValueOnce(new Error("synthetic wait write failure"))
    await expect(decideApproval(fake.db, { waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1",
      expectedRevision: 5, clientMessageId: "review_wait_failure", decision: "approved", now: new Date("2026-09-01T00:00:00.000Z") }))
      .rejects.toThrow("synthetic wait write failure")
    expect(fake.approvalUpdateMany).toHaveBeenCalledOnce()
    expect(fake.tx.applicationTaskEvent.create).toHaveBeenCalledOnce()
    expect(fake.outbox.filter(row => row.topic === "agent.reviewed-fill.dispatch")).toHaveLength(1)
    expect(fake.events).toHaveLength(0)
  })
  it("projects a question as a durable wait without creating another Turn", async () => {
    const fake = fakeDb()
    const result = await createQuestionWait(fake.db, {
      questionId: "question_1", sessionId: "session_1", userId: "user_1", turnId: "turn_1", toolCallId: "call_1",
      stage: "profile", question: "Work authorisation?", options: [{ value: "yes", label: "Yes" }], expectedTurnRevision: 4,
    })

    expect(result).toEqual({ itemId: "agent-wait:question:question_1", turnRevision: 5 })
    expect(fake.tx.agentTurn.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "waiting_for_user" }) }))
    expect(fake.tx.agentTurn.findFirst).toHaveBeenCalledTimes(1)
  })

  it("answers the original question, wakes the same Turn, and keeps raw answer out of facts", async () => {
    const fake = fakeDb()
    fake.turn.status = "waiting_for_user"
    fake.turn.revision = 5
    const result = await answerQuestion(fake.db, {
      waitId: "question_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "answer_1", answer: "yes",
    })

    expect(result).toMatchObject({ disposition: "resolved", status: "answered", turnId: "turn_1", toolCallId: "call_1", nextTurnRevision: 6 })
    expect(fake.item.content.answer).toBe("yes")
    expect(JSON.stringify(fake.events.map((event) => event.payload))).not.toContain("yes")
    expect(JSON.stringify(fake.outbox)).not.toContain("yes")
    expect(fake.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "question.answered", taskId: null }),
      expect.objectContaining({ type: "turn.wakeup", taskId: null }),
    ]))
    expect(fake.outbox).toEqual(expect.arrayContaining([
      expect.objectContaining({ topic: "agent.session.event", payload: expect.objectContaining({ type: "question.answered", taskId: null }) }),
      expect.objectContaining({ topic: "agent.turn.wakeup", payload: expect.objectContaining({ type: "turn.wakeup", taskId: null }) }),
    ]))
  })

  it("returns an idempotent duplicate and does not attempt a second answer", async () => {
    const fake = fakeDb()
    fake.turn.status = "waiting_for_user"
    fake.turn.revision = 5
    const first = await answerQuestion(fake.db, {
      waitId: "question_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "answer_retry", answer: "yes",
    })
    const second = await answerQuestion(fake.db, {
      waitId: "question_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "answer_retry", answer: "yes",
    })

    expect(first.disposition).toBe("resolved")
    expect(second).toMatchObject({ disposition: "duplicate", sequence: first.sequence, turnId: "turn_1" })
    expect(fake.tx.agentItem.updateMany).toHaveBeenCalledTimes(1)
  })

  it.each([
    { decision: "approved" as const, taskId: "task_approval" },
    { decision: "rejected" as const, taskId: "task_approval" },
    { decision: "approved" as const, taskId: null },
    { decision: "rejected" as const, taskId: null },
  ])("resolves a scoped $decision approval with persisted task lineage $taskId", async ({ decision, taskId }) => {
    const fake = fakeDb(taskId)
    fake.turn.status = "waiting_for_approval"
    fake.turn.revision = 5
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.status = "started"
    fake.item.revision = 0
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }
    const result = await decideApproval(fake.db, {
      waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: `approval_1_${decision}_${taskId ?? "turn"}`, decision, now: new Date("2026-09-01T00:00:00.000Z"),
    })

    expect(result).toMatchObject({ status: decision, turnId: "turn_1", toolCallId: "call_approval" })
    expect(fake.approval.status).toBe(decision)
    expect(fake.turn.id).toBe("turn_1")
    expect(fake.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "approval.resolved", taskId }),
      expect.objectContaining({ type: "turn.wakeup", taskId: null }),
    ]))
    expect(fake.outbox).toEqual(expect.arrayContaining([
      expect.objectContaining({ topic: "agent.session.event", payload: expect.objectContaining({ type: "approval.resolved", taskId }) }),
      expect.objectContaining({ topic: "agent.turn.wakeup", payload: expect.objectContaining({ type: "turn.wakeup", taskId: null }) }),
    ]))

    const persisted = fake.events.find((event) => event.type === "approval.resolved")
    expect(persisted?.payload).toMatchObject({ status: decision, answerAvailable: false })
    const persistedOutbox = fake.outbox.find((event) => event.topic === "agent.session.event" && event.payload.type === "approval.resolved")
    expect(persistedOutbox?.payload.payload).toMatchObject({ status: decision, answerAvailable: false })
    const timelineRow = persisted && {
      id: persisted.id,
      sessionId: persisted.sessionId,
      turnId: persisted.turnId,
      itemId: persisted.itemId,
      taskId: persisted.taskId,
      sequence: persisted.sequence,
      type: persisted.type,
      actor: persisted.actor,
      payload: persisted.payload,
    }
    const timeline = timelineRow && projectApprovalLedgerRow(timelineRow, "session_1", value => redactSensitiveValue(value, null, 0, 6))
    expect(timeline?.payload).toMatchObject({ status: decision, answerAvailable: false })
    const requested = normalizeTimelineEvent({
      schemaVersion: "agent-harness.v2", id: "request_1", sessionId: "session_1", turnId: "turn_1", itemId: null, taskId,
      type: "approval.requested", actor: "orchestrator", sequence: "9",
      payload: { approvalId: "approval_1", action: "submit_application", revision: 4, scopeHash: `sha256:${"a".repeat(64)}` },
    })
    const resolved = timeline && normalizeTimelineEvent(timeline)
    expect(requested).not.toBeNull()
    expect(resolved).not.toBeNull()
    let state = reduceApprovalLedger(createApprovalLedgerState("session_1"), requested)
    state = reduceApprovalLedger(state, resolved)
    expect(selectApprovalLedgerProjection(state)).toMatchObject({ pendingCount: 0, approvals: [{ status: decision }] })
  })

  it("fails closed when the submit nonce rotates between validation and decision CAS", async () => {
    const fake = fakeDb("application_task_1")
    fake.turn.status = "waiting_for_approval"
    fake.turn.revision = 5
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.status = "started"
    fake.item.revision = 0
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }
    fake.approvalUpdateMany.mockImplementationOnce(async ({ where, data }: { where: Row; data: Row }) => {
      fake.approval.scopeHash = "rotated_scope"
      fake.approval.nonceHash = "rotated_nonce"
      if (where.scopeHash !== fake.approval.scopeHash || where.nonceHash !== fake.approval.nonceHash) return { count: 0 }
      Object.assign(fake.approval, data)
      return { count: 1 }
    })

    await expect(decideApproval(fake.db, {
      waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "legacy-approval:approval_1:approved", decision: "approved", now: new Date("2026-09-01T00:00:00.000Z"),
    }, { receiptFence: { type: "submit_application", scopeHash: "scope_hash", nonceHash: "nonce_hash" } })).rejects.toMatchObject({ code: "wait_not_pending" })

    expect(fake.approvalUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ type: "submit_application", scopeHash: "scope_hash", nonceHash: "nonce_hash" }) }))
    expect(fake.turn.revision).toBe(5)
    expect(fake.item.status).toBe("started")
    expect(fake.events).toHaveLength(0)
    expect(fake.outbox).toHaveLength(0)
  })

  it("rejects a generic submit approval found inside the broker transaction", async () => {
    const fake = fakeDb()
    fake.turn.status = "waiting_for_approval"
    fake.turn.revision = 5
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.status = "started"
    fake.item.revision = 0
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }

    await expect(decideApproval(fake.db, {
      waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "generic-submit-guard", decision: "approved", now: new Date("2026-09-01T00:00:00.000Z"),
    }, { rejectSubmitApproval: true })).rejects.toMatchObject({ code: "wait_scope_mismatch" })

    expect(fake.approvalUpdateMany).not.toHaveBeenCalled()
    expect(fake.events).toHaveLength(0)
    expect(fake.outbox).toHaveLength(0)
  })
})
